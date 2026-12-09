
import { NextRequest, NextResponse } from 'next/server';
import { mkdir, unlink, stat } from 'fs/promises';
import path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ytdl from '@distube/ytdl-core';
import { fetch as undiciFetch, type Dispatcher, type Response as UndiciResponse } from 'undici';
import { getAuthUser } from '@/lib/auth';
import { saveSummary } from '@/lib/database';
import { processFileWithAI, MediaProcessingError } from '@/lib/file-processing';
import { DocumentExtractionError } from '@/lib/document-processor';
import { generateSummary, SummaryGenerationError } from '@/lib/ai';
import {
    ArticleExtractionError,
    extractArticleFromHtml,
    isHtmlContentType,
    MAX_HTML_BYTES,
} from '@/lib/article-extractor';
import {
    extractYouTubeVideoId,
    fetchYouTubeTranscriptText,
    type YouTubeTranscriptFailureReason,
} from '@/lib/youtube-transcript';
import { checkRateLimit, getClientIp, createRateLimitResponse } from '@/lib/rate-limit';
import {
    assertPublicHttpUrl,
    resolvePinnedPublicHttpUrl,
    createPinnedFetchDispatcher,
    MAX_URL_LENGTH,
} from '@/lib/url-security';
import {
    createProcessingBudget,
    isProcessingAbort,
    combineAbortSignals,
    MEDIA_PROCESSING_BUDGET_MS,
    ProcessingTimeoutError,
} from '@/lib/processing-budget';

export const runtime = 'nodejs';

const execFileAsync = promisify(execFile);
export const maxDuration = 300;

const MEDIA_EXTENSIONS = new Set([
    '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.webm', '.mp4', '.mov', '.avi', '.mkv',
]);

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const GENERIC_URL_ERROR = "We couldn't read that link. Try a direct article or video URL.";

class YouTubeFallbackError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'YouTubeFallbackError';
    }
}

async function fetchWithValidatedRedirects(
    initialUrl: string,
    budgetSignal?: AbortSignal
): Promise<{ response: UndiciResponse; finalUrl: string; dispatcher: Dispatcher }> {
    let currentUrl = initialUrl;

    for (let i = 0; i <= MAX_REDIRECTS; i++) {
        const { address, family } = await resolvePinnedPublicHttpUrl(currentUrl);
        const dispatcher = createPinnedFetchDispatcher(address, family);
        const signal = combineAbortSignals(AbortSignal.timeout(FETCH_TIMEOUT_MS), budgetSignal);

        let response: UndiciResponse;
        try {
            response = await undiciFetch(currentUrl, {
                redirect: 'manual',
                signal,
                dispatcher,
            });
        } catch (err) {
            await dispatcher.close().catch(() => {});
            throw err;
        }

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            await response.body?.cancel().catch(() => {});
            await dispatcher.close().catch(() => {});
            if (!location) {
                throw new Error(`Redirect (${response.status}) missing Location header`);
            }
            if (i === MAX_REDIRECTS) {
                throw new Error('Too many redirects');
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }

        return { response, finalUrl: currentUrl, dispatcher };
    }

    throw new Error('Too many redirects');
}

export async function POST(request: NextRequest) {
    const requestId = randomUUID();
    let budget = createProcessingBudget();
    const ip = getClientIp(request);
    const rateLimit = await checkRateLimit(`process-url:${ip}`, { limit: 10, windowMs: 60 * 1000 });
    if (!rateLimit.success) {
        budget.clear();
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
        if (trimmedUrl.length > MAX_URL_LENGTH || /[\u0000-\u001F\u007F]/.test(trimmedUrl)) {
            return NextResponse.json({ success: false, error: GENERIC_URL_ERROR }, { status: 400 });
        }

        const parsedUrl = await assertPublicHttpUrl(trimmedUrl);
        const safeUrl = parsedUrl.toString();

        // Create uploads directory (using tmpdir on serverless / Vercel)
        const uploadsDir = process.env.VERCEL || process.env.NODE_ENV === 'production'
            ? path.join(tmpdir(), 'uploads')
            : path.join(process.cwd(), 'uploads');
        await mkdir(uploadsDir, { recursive: true });

        const fileId = randomUUID();
        let mimeType = 'application/octet-stream';
        let originalName = 'downloaded_file';

        const host = parsedUrl.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
        const isYouTube = host === 'youtube.com' || host === 'youtu.be';

        if (isYouTube) {
            console.log(`[URL] Processing YouTube host: ${host}`);
            budget.clear();
            budget = createProcessingBudget(MEDIA_PROCESSING_BUDGET_MS);
            const videoId = extractYouTubeVideoId(safeUrl);
            let transcriptFailure: YouTubeTranscriptFailureReason = 'unavailable';

            if (videoId) {
                const transcript = await fetchYouTubeTranscriptText(videoId, budget.signal);
                if (isProcessingAbort(undefined, budget.signal)) {
                    throw new ProcessingTimeoutError();
                }

                if (transcript.ok) {
                    console.log(
                        `[URL] YouTube transcript fetched via ${transcript.source} (${transcript.segmentCount} segments); skipping audio download`
                    );
                    const summaryData = await generateSummary(transcript.text, 'transcript', budget.signal);
                    if (isProcessingAbort(undefined, budget.signal)) {
                        throw new ProcessingTimeoutError();
                    }

                    const processingTime = Date.now() - startTime;
                    const dbEntry = {
                        id: randomUUID(),
                        userId: payload.userId,
                        fileName: `YouTube Video (${videoId})`,
                        fileType: 'video',
                        fileSize: Buffer.byteLength(transcript.text, 'utf8'),
                        summary: summaryData.summary,
                        keyPoints: summaryData.keyPoints,
                        chapters: summaryData.chapters,
                        speakers: summaryData.speakers,
                        createdAt: new Date().toISOString(),
                        processingTime,
                    };

                    await saveSummary(dbEntry);
                    return NextResponse.json({ success: true, summary: dbEntry });
                }

                transcriptFailure = transcript.reason;
            }

            const outputBase = path.join(uploadsDir, fileId);
            let downloaded = false;

            // 1. Try system yt-dlp first (execFile without shell)
            try {
                const { stdout: jsonOutput } = await execFileAsync(
                    'yt-dlp',
                    [safeUrl, '--dump-json', '--no-warnings', '--no-playlist', '--prefer-free-formats'],
                    { timeout: 60_000, maxBuffer: 10 * 1024 * 1024, signal: budget.signal }
                );
                try {
                    const metadata = JSON.parse(jsonOutput);
                    if (metadata && metadata.title) {
                        originalName = `${metadata.title.replace(/[^\w\s]/gi, '')}.mp3`;
                    }
                } catch (e) {
                    originalName = `youtube_${fileId}.mp3`;
                }

                await execFileAsync(
                    'yt-dlp',
                    [safeUrl, '-x', '--audio-format', 'mp3', '--no-playlist', '--no-warnings', '-o', `${outputBase}.%(ext)s`],
                    { timeout: 240_000, maxBuffer: 10 * 1024 * 1024, signal: budget.signal }
                );
                tempFilePath = `${outputBase}.mp3`;
                mimeType = 'audio/mp3';
                downloaded = true;
            } catch (ytDlpError: any) {
                if (isProcessingAbort(ytDlpError, budget.signal)) {
                    throw ytDlpError;
                }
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

                    const info = await ytdl.getInfo(safeUrl, agent ? { agent } : undefined);
                    const title = info.videoDetails?.title ? info.videoDetails.title.replace(/[^\w\s]/gi, '') : fileId;
                    originalName = `${title}.mp4`;
                    tempFilePath = path.join(uploadsDir, `${fileId}.mp4`);

                    const audioStream = ytdl(safeUrl, {
                        filter: 'audioonly',
                        quality: 'highestaudio',
                        ...(agent ? { agent } : {})
                    });
                    const fileStream = createWriteStream(tempFilePath);
                    await pipeline(audioStream, fileStream, { signal: budget.signal });
                    mimeType = 'audio/mp4';
                    downloaded = true;
                } catch (ytdlError: any) {
                    console.error('[URL] ytdl-core fallback failed:', ytdlError);
                    const msg = ytdlError?.message || '';
                    const isBotCheck = msg.includes('Sign in to confirm you’re not a bot') || msg.includes('bot');

                    if (transcriptFailure === 'blocked') {
                        throw new YouTubeFallbackError(
                            'YouTube is blocking transcript and audio access from our servers for this video. Please upload the audio or video file directly.'
                        );
                    }
                    if (transcriptFailure === 'unavailable') {
                        throw new YouTubeFallbackError(
                            'This YouTube video is unavailable, private, or age-restricted. Please upload the audio or video file directly.'
                        );
                    }
                    if (transcriptFailure === 'timeout') {
                        throw new YouTubeFallbackError(
                            "YouTube didn't respond in time. Please try again or upload the audio or video file directly."
                        );
                    }
                    if (isBotCheck) {
                        throw new YouTubeFallbackError(
                            'This YouTube video has no captions and requires verification to download audio. Please upload the audio or video file directly.'
                        );
                    }
                    throw new YouTubeFallbackError(
                        "This YouTube video has no captions and its audio couldn't be downloaded right now. Please upload the audio or video file directly."
                    );
                }
            }

        } else {
            console.log(`[URL] Processing Generic host: ${parsedUrl.hostname}`);

            const { response, finalUrl, dispatcher } = await fetchWithValidatedRedirects(safeUrl, budget.signal);
            try {
                if (!response.ok) {
                    throw new Error(`Failed to fetch URL: ${response.status} ${response.statusText}`);
                }

                const contentLengthHeader = response.headers.get('content-length');
                const contentType = response.headers.get('content-type');
                if (isHtmlContentType(contentType)) {
                    if (contentLengthHeader) {
                        const contentLength = Number(contentLengthHeader);
                        if (!Number.isNaN(contentLength) && contentLength > MAX_HTML_BYTES) {
                            await response.body?.cancel().catch(() => {});
                            throw new Error(`Content-Length exceeds ${MAX_HTML_BYTES} bytes`);
                        }
                    }

                    if (!response.body) throw new Error('Empty response body');

                    const reader = response.body.getReader();
                    const chunks: Buffer[] = [];
                    let totalHtmlBytes = 0;

                    while (true) {
                        if (budget.signal.aborted) {
                            await reader.cancel().catch(() => {});
                            throw new ProcessingTimeoutError();
                        }
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (value) {
                            totalHtmlBytes += value.byteLength;
                            if (totalHtmlBytes > MAX_HTML_BYTES) {
                                await reader.cancel().catch(() => {});
                                throw new Error('Downloaded HTML exceeded 5MB limit');
                            }
                            chunks.push(Buffer.from(value));
                        }
                    }

                    const html = Buffer.concat(chunks).toString('utf8');
                    const article = extractArticleFromHtml(html, finalUrl);
                    const articleInput = article.title
                        ? `Title: ${article.title}${article.byline ? `\nBy: ${article.byline}` : ''}\n\n${article.textContent}`
                        : article.textContent;

                    const summaryData = await generateSummary(articleInput, 'document', budget.signal);
                    if (isProcessingAbort(undefined, budget.signal)) {
                        throw new ProcessingTimeoutError();
                    }

                    const processingTime = Date.now() - startTime;
                    const articleName = (article.title || new URL(finalUrl).hostname).slice(0, 120);
                    const dbEntry = {
                        id: randomUUID(),
                        userId: payload.userId,
                        fileName: articleName,
                        fileType: 'document',
                        fileSize: totalHtmlBytes,
                        summary: summaryData.summary,
                        keyPoints: summaryData.keyPoints,
                        chapters: summaryData.chapters,
                        speakers: summaryData.speakers,
                        createdAt: new Date().toISOString(),
                        processingTime,
                    };

                    await saveSummary(dbEntry);
                    return NextResponse.json({ success: true, summary: dbEntry });
                }

                if (contentLengthHeader) {
                    const contentLength = Number(contentLengthHeader);
                    if (!Number.isNaN(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
                        await response.body?.cancel().catch(() => {});
                        throw new Error(`Content-Length exceeds ${MAX_DOWNLOAD_BYTES} bytes`);
                    }
                }

                if (contentType) mimeType = contentType;

                const rawExt = path.extname(new URL(finalUrl).pathname).slice(0, 10);
                const ext = /^[.a-zA-Z0-9_-]+$/.test(rawExt) ? rawExt : '';
                const normalizedCt = (contentType || '').split(';')[0].trim().toLowerCase();
                if (
                    normalizedCt.startsWith('audio/') ||
                    normalizedCt.startsWith('video/') ||
                    MEDIA_EXTENSIONS.has(ext.toLowerCase())
                ) {
                    budget.clear();
                    budget = createProcessingBudget(MEDIA_PROCESSING_BUDGET_MS);
                }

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
                        if (budget.signal.aborted) {
                            await reader.cancel().catch(() => {});
                            throw new ProcessingTimeoutError();
                        }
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
            } finally {
                await dispatcher.close().catch(() => {});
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

            if (isProcessingAbort(undefined, budget.signal)) {
                throw new ProcessingTimeoutError();
            }

            // Process with AI logic
            const summaryData = await processFileWithAI(tempFilePath, mimeType, stats.size, uploadsDir, budget.signal);
            if (isProcessingAbort(undefined, budget.signal)) {
                throw new ProcessingTimeoutError();
            }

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
        if (isProcessingAbort(error, budget.signal)) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'This file is taking too long to process. Please try a smaller or shorter file.',
                },
                {
                    status: 504,
                    headers: { 'Cache-Control': 'private, no-store' },
                }
            );
        }
        const msg = String(error?.message || '');
        if (msg.includes('25MB limit') || msg.includes('5MB limit') || msg.includes('Content-Length exceeds')) {
            return NextResponse.json(
                { success: false, error: 'The linked file is too large to process.' },
                { status: 413 }
            );
        }
        if (error instanceof MediaProcessingError) {
            return NextResponse.json(
                { success: false, error: error.message },
                { status: error.status }
            );
        }
        if (error instanceof ArticleExtractionError || error instanceof YouTubeFallbackError) {
            return NextResponse.json(
                { success: false, error: error.message },
                { status: 422 }
            );
        }
        if (error instanceof DocumentExtractionError) {
            const status = error.category === 'scanned-too-large' ? 413 : 400;
            return NextResponse.json(
                { success: false, error: error.message },
                { status }
            );
        }
        if (error instanceof SummaryGenerationError) {
            return NextResponse.json(
                { success: false, error: error.message },
                {
                    status: 502,
                    headers: { 'Cache-Control': 'private, no-store' },
                }
            );
        }
        return NextResponse.json(
            { success: false, error: GENERIC_URL_ERROR },
            { status: 400 }
        );
    } finally {
        budget.clear();
        if (tempFilePath) await unlink(tempFilePath).catch(() => { });
    }
}
