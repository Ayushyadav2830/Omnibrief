
import { NextRequest, NextResponse } from 'next/server';
import { mkdir, unlink, stat } from 'fs/promises';
import path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { exec } from 'child_process';
import { promisify } from 'util';
import dns from 'dns/promises';
import net from 'net';
import ytdl from '@distube/ytdl-core';
import { getAuthUser } from '@/lib/auth';
import { saveSummary } from '@/lib/database';
import { processFileWithAI } from '@/lib/file-processing';
import { checkRateLimit, getClientIp, createRateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const execAsync = promisify(exec);
export const maxDuration = 300; // 5 minutes timeout for processing

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const GENERIC_URL_ERROR = "We couldn't read that link. Try a direct article or video URL.";

const PRIVATE_IP_BLOCKLIST = new net.BlockList();
PRIVATE_IP_BLOCKLIST.addSubnet('0.0.0.0', 8, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_IP_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_IP_BLOCKLIST.addAddress('::1', 'ipv6');
PRIVATE_IP_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_IP_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');

function isBlockedIp(address: string): boolean {
    const cleaned = address.toLowerCase();
    if (cleaned.startsWith('::ffff:')) {
        const ipv4Part = cleaned.slice(7);
        if (net.isIPv4(ipv4Part) && PRIVATE_IP_BLOCKLIST.check(ipv4Part, 'ipv4')) {
            return true;
        }
    }
    const family = net.isIP(cleaned);
    if (family === 4) {
        return PRIVATE_IP_BLOCKLIST.check(cleaned, 'ipv4');
    }
    if (family === 6) {
        return PRIVATE_IP_BLOCKLIST.check(cleaned, 'ipv6');
    }
    return true;
}

async function assertPublicHttpUrl(raw: string): Promise<URL> {
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch {
        throw new Error('Invalid URL format');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Disallowed protocol: ${parsed.protocol}`);
    }

    if (parsed.username || parsed.password) {
        throw new Error('Credentials in URL are not allowed');
    }

    if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
        throw new Error(`Disallowed port: ${parsed.port}`);
    }

    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (
        !hostname ||
        hostname === 'localhost' ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal')
    ) {
        throw new Error(`Disallowed hostname: ${hostname}`);
    }

    const bareHost = hostname.startsWith('[') && hostname.endsWith(']')
        ? hostname.slice(1, -1)
        : hostname;

    if (net.isIP(bareHost)) {
        if (isBlockedIp(bareHost)) {
            throw new Error(`Blocked IP literal: ${bareHost}`);
        }
        return parsed;
    }

    const records = await dns.lookup(bareHost, { all: true });
    if (!records || records.length === 0) {
        throw new Error(`DNS lookup returned no addresses for ${bareHost}`);
    }
    for (const record of records) {
        if (isBlockedIp(record.address)) {
            throw new Error(`DNS resolved to private/reserved IP: ${record.address}`);
        }
    }

    return parsed;
}

async function fetchWithValidatedRedirects(initialUrl: string): Promise<{ response: Response; finalUrl: string }> {
    let currentUrl = initialUrl;

    for (let i = 0; i <= MAX_REDIRECTS; i++) {
        await assertPublicHttpUrl(currentUrl);
        const response = await fetch(currentUrl, {
            redirect: 'manual',
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            await response.body?.cancel().catch(() => {});
            if (!location) {
                throw new Error(`Redirect (${response.status}) missing Location header`);
            }
            if (i === MAX_REDIRECTS) {
                throw new Error('Too many redirects');
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }

        return { response, finalUrl: currentUrl };
    }

    throw new Error('Too many redirects');
}

export async function POST(request: NextRequest) {
    const requestId = randomUUID();
    const ip = getClientIp(request);
    const rateLimit = checkRateLimit(`process-url:${ip}`, { limit: 10, windowMs: 60 * 1000 });
    if (!rateLimit.success) {
        return createRateLimitResponse(rateLimit.reset);
    }

    const startTime = Date.now();
    let tempFilePath = '';

    try {
        // Verify authentication
        const payload = await getAuthUser();
        if (!payload) {
            return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
        }

        const { url } = await request.json();
        if (!url || typeof url !== 'string') {
            return NextResponse.json({ success: false, error: GENERIC_URL_ERROR }, { status: 400 });
        }

        const trimmedUrl = url.trim();
        await assertPublicHttpUrl(trimmedUrl);

        // Create uploads directory (using tmpdir on serverless / Vercel)
        const uploadsDir = process.env.VERCEL || process.env.NODE_ENV === 'production'
            ? path.join(tmpdir(), 'uploads')
            : path.join(process.cwd(), 'uploads');
        await mkdir(uploadsDir, { recursive: true });

        const fileId = randomUUID();
        let mimeType = 'application/octet-stream';
        let originalName = 'downloaded_file';

        // Detect if YouTube (Flexible regex used for fallback/robustness)
        const isYouTube = /^(https?:\/\/)?(www\.|m\.)?(youtube\.com|youtu\.be)\/.+$/.test(trimmedUrl);

        if (isYouTube) {
            console.log(`[URL] Processing YouTube URL: ${trimmedUrl}`);
            const outputBase = path.join(uploadsDir, fileId);
            let downloaded = false;

            // 1. Try system yt-dlp first
            try {
                const { stdout: jsonOutput } = await execAsync(`yt-dlp "${url}" --dump-json --no-warnings --no-playlist --prefer-free-formats --no-check-certificate`);
                try {
                    const metadata = JSON.parse(jsonOutput);
                    if (metadata && metadata.title) {
                        originalName = `${metadata.title.replace(/[^\w\s]/gi, '')}.mp3`;
                    }
                } catch (e) {
                    originalName = `youtube_${fileId}.mp3`;
                }

                const cmd = `yt-dlp "${url}" -x --audio-format mp3 --no-playlist --no-check-certificate --no-warnings -o "${outputBase}.%(ext)s"`;
                await execAsync(cmd);
                tempFilePath = `${outputBase}.mp3`;
                mimeType = 'audio/mp3';
                downloaded = true;
            } catch (ytDlpError: any) {
                console.warn('[URL] System yt-dlp unavailable/failed, using ytdl-core fallback:', ytDlpError?.message);
            }

            // 2. Pure JS Node.js fallback using @distube/ytdl-core if system yt-dlp fails or is missing
            if (!downloaded) {
                try {
                    let agent: any = undefined;
                    if (process.env.YOUTUBE_COOKIE) {
                        try {
                            const raw = process.env.YOUTUBE_COOKIE.trim();
                            const cookies = raw.startsWith('[') ? JSON.parse(raw) : JSON.parse(Buffer.from(raw, 'base64').toString('utf-8'));
                            agent = ytdl.createAgent(cookies);
                            console.log('[URL] Initialized YouTube agent with provided cookies');
                        } catch (e) {
                            console.warn('[URL] Failed to parse YOUTUBE_COOKIE JSON:', e);
                        }
                    }

                    const info = await ytdl.getInfo(url, agent ? { agent } : undefined);
                    const title = info.videoDetails?.title ? info.videoDetails.title.replace(/[^\w\s]/gi, '') : fileId;
                    originalName = `${title}.mp4`;
                    tempFilePath = path.join(uploadsDir, `${fileId}.mp4`);

                    const audioStream = ytdl(url, {
                        filter: 'audioonly',
                        quality: 'highestaudio',
                        ...(agent ? { agent } : {})
                    });
                    const fileStream = createWriteStream(tempFilePath);
                    await pipeline(audioStream, fileStream);
                    mimeType = 'audio/mp4';
                    downloaded = true;
                } catch (ytdlError: any) {
                    console.error('[URL] ytdl-core fallback failed:', ytdlError);
                    const msg = ytdlError?.message || '';
                    if (msg.includes('Sign in to confirm you’re not a bot') || msg.includes('bot')) {
                        throw new Error('YouTube bot verification detected on server. Please upload the audio/video file directly via "Upload File", or add YOUTUBE_COOKIE to Vercel environment variables.');
                    }
                    throw new Error(`Failed to download YouTube video: ${msg || 'Stream download failed'}`);
                }
            }

        } else {
            console.log(`[URL] Processing Generic URL: ${trimmedUrl}`);

            const { response, finalUrl } = await fetchWithValidatedRedirects(trimmedUrl);
            if (!response.ok) {
                throw new Error(`Failed to fetch URL: ${response.status} ${response.statusText}`);
            }

            const contentLengthHeader = response.headers.get('content-length');
            if (contentLengthHeader) {
                const contentLength = Number(contentLengthHeader);
                if (!Number.isNaN(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
                    await response.body?.cancel().catch(() => {});
                    throw new Error(`Content-Length exceeds ${MAX_DOWNLOAD_BYTES} bytes`);
                }
            }

            const contentType = response.headers.get('content-type');
            if (contentType) mimeType = contentType;

            const rawExt = path.extname(new URL(finalUrl).pathname).slice(0, 10);
            const ext = /^[.a-zA-Z0-9_-]+$/.test(rawExt) ? rawExt : '';
            tempFilePath = path.join(uploadsDir, `${randomUUID()}${ext}`);
            if (!tempFilePath.startsWith(uploadsDir + path.sep)) {
                throw new Error('Bad path');
            }

            const urlBase = path.basename(new URL(finalUrl).pathname);
            originalName = urlBase || `download_${fileId}${ext || '.html'}`;

            if (!response.body) throw new Error('Empty response body');

            const reader = response.body.getReader();
            const fileStream = createWriteStream(tempFilePath);
            let totalBytes = 0;

            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        totalBytes += value.byteLength;
                        if (totalBytes > MAX_DOWNLOAD_BYTES) {
                            await reader.cancel().catch(() => {});
                            throw new Error('Downloaded file exceeded 25MB limit');
                        }
                        if (!fileStream.write(value)) {
                            await new Promise<void>((resolve, reject) => {
                                fileStream.once('drain', resolve);
                                fileStream.once('error', reject);
                            });
                        }
                    }
                }
                await new Promise<void>((resolve, reject) => {
                    fileStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
                });
            } catch (streamErr) {
                fileStream.destroy();
                throw streamErr;
            }
        }

        // Get file verification
        // Check if file exists (generic or youtube result)
        try {
            const stats = await stat(tempFilePath);
            console.log(`[URL] Downloaded ${stats.size} bytes`);

            if (stats.size === 0) {
                throw new Error('Downloaded file is empty');
            }

            // Process with AI logic
            const summaryData = await processFileWithAI(tempFilePath, mimeType, stats.size, uploadsDir);

            const processingTime = Date.now() - startTime;

            // Save summary to database
            const dbEntry = {
                id: randomUUID(),
                userId: payload.userId,
                fileName: originalName,
                fileType: summaryData.fileType,
                fileSize: stats.size,
                summary: summaryData.summary,
                keyPoints: summaryData.keyPoints,
                chapters: summaryData.chapters,
                speakers: summaryData.speakers,
                createdAt: new Date().toISOString(),
                processingTime,
            };

            await saveSummary(dbEntry);

            return NextResponse.json({
                success: true,
                summary: dbEntry,
            });

        } catch (err: any) {
            if (err.code === 'ENOENT') {
                throw new Error(`File not found after download: ${tempFilePath}`);
            }
            throw err;
        }

    } catch (error: any) {
        console.error(`[process-url][${requestId}] Error:`, error);
        const msg = String(error?.message || '');
        if (msg.includes('25MB limit') || msg.includes('Content-Length exceeds')) {
            return NextResponse.json(
                { success: false, error: 'The linked file is too large to process.' },
                { status: 413 }
            );
        }
        return NextResponse.json(
            { success: false, error: GENERIC_URL_ERROR },
            { status: 400 }
        );
    } finally {
        if (tempFilePath) await unlink(tempFilePath).catch(() => { });
    }
}
