import { YoutubeTranscript } from 'youtube-transcript';
import { combineAbortSignals } from './processing-budget';

export const YOUTUBE_TRANSCRIPT_TIMEOUT_MS = 10_000;
export const PER_CLIENT_TIMEOUT_MS = 3_000;
const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

export type YouTubeTranscriptFailureReason =
    | 'no_captions'
    | 'blocked'
    | 'unavailable'
    | 'timeout';

export type YouTubeTranscriptSource =
    | 'innertube-android'
    | 'innertube-ios'
    | 'innertube-web'
    | 'watch-page';

export type YouTubeTranscriptResult =
    | { ok: true; text: string; segmentCount: number; source: YouTubeTranscriptSource }
    | { ok: false; reason: YouTubeTranscriptFailureReason };

interface InnerTubeClientProfile {
    source: Exclude<YouTubeTranscriptSource, 'watch-page'>;
    clientId: string;
    clientVersion: string;
    userAgent: string;
    client: Record<string, string | number>;
}

const INNERTUBE_CLIENTS: InnerTubeClientProfile[] = [
    {
        source: 'innertube-android',
        clientId: '3',
        clientVersion: '20.10.38',
        userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip',
        client: {
            clientName: 'ANDROID',
            clientVersion: '20.10.38',
            androidSdkVersion: 30,
            hl: 'en',
        },
    },
    {
        source: 'innertube-ios',
        clientId: '5',
        clientVersion: '20.10.4',
        userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X)',
        client: {
            clientName: 'IOS',
            clientVersion: '20.10.4',
            deviceModel: 'iPhone16,2',
            hl: 'en',
        },
    },
    {
        source: 'innertube-web',
        clientId: '1',
        clientVersion: '2.20250925.01.00',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        client: {
            clientName: 'WEB',
            clientVersion: '2.20250925.01.00',
            hl: 'en',
        },
    },
];

interface CaptionTrack {
    baseUrl: string;
    languageCode?: string;
    kind?: string;
}

/**
 * Extracts a validated 11-character YouTube video ID from:
 * - youtube.com/watch?v=ID (including www. and m.)
 * - youtu.be/ID
 * - youtube.com/shorts/ID
 * - youtube.com/embed/ID
 * - youtube.com/live/ID
 */
export function extractYouTubeVideoId(rawUrl: string): string | null {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return null;
    }

    const host = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
    if (host !== 'youtube.com' && host !== 'youtu.be') {
        return null;
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    let candidate: string | null = null;

    if (host === 'youtu.be') {
        candidate = segments[0] ?? null;
    } else if (parsed.pathname === '/watch' || parsed.pathname.startsWith('/watch/')) {
        candidate = parsed.searchParams.get('v');
    } else if (
        segments.length >= 2 &&
        (segments[0] === 'shorts' || segments[0] === 'embed' || segments[0] === 'live')
    ) {
        candidate = segments[1];
    }

    if (!candidate || !VIDEO_ID_REGEX.test(candidate)) {
        return null;
    }

    return candidate;
}

function decodeHtmlEntities(text: string): string {
    return text
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function stripNestedTags(raw: string): string {
    return decodeHtmlEntities(raw.replace(/<[^>]*>/g, ' '));
}

function formatOffset(offsetMs: number): string {
    const totalSec = Math.max(0, Math.floor(offsetMs / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function parseCaptionXml(xml: string): { text: string; segmentCount: number } | null {
    if (!xml || /^\s*(?:<!doctype|<html)/i.test(xml)) {
        return null;
    }

    const lines: string[] = [];

    // Format 3: <timedtext format="3"><body><p t="1200" d="2160">...</p>
    const format3Matches = xml.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi);
    for (const match of format3Matches) {
        const attrs = match[1] || '';
        const body = stripNestedTags(match[2] || '');
        if (!body) continue;
        const tMatch = attrs.match(/\bt="(\d+(?:\.\d+)?)"/i);
        const offsetMs = tMatch ? Number(tMatch[1]) : 0;
        lines.push(`[${formatOffset(offsetMs)}] ${body}`);
    }

    // Legacy: <transcript><text start="1.2" dur="2.16">...</text></transcript>
    if (lines.length === 0) {
        const legacyMatches = xml.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi);
        for (const match of legacyMatches) {
            const attrs = match[1] || '';
            const body = stripNestedTags(match[2] || '');
            if (!body) continue;
            const startMatch = attrs.match(/\bstart="(\d+(?:\.\d+)?)"/i);
            const offsetMs = startMatch ? Number(startMatch[1]) * 1000 : 0;
            lines.push(`[${formatOffset(offsetMs)}] ${body}`);
        }
    }

    if (lines.length === 0) {
        return null;
    }

    return {
        text: lines.join('\n'),
        segmentCount: lines.length,
    };
}

function selectCaptionTrack(tracks: CaptionTrack[]): CaptionTrack | null {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;

    const englishManual = tracks.find(
        (t) => typeof t.baseUrl === 'string' && t.languageCode?.toLowerCase().startsWith('en') && t.kind !== 'asr'
    );
    if (englishManual) return englishManual;

    const englishAsr = tracks.find(
        (t) => typeof t.baseUrl === 'string' && t.languageCode?.toLowerCase().startsWith('en')
    );
    if (englishAsr) return englishAsr;

    return tracks.find((t) => typeof t.baseUrl === 'string') ?? null;
}

function classifyPlayability(
    status: string | undefined,
    reasonText: string | undefined
): Exclude<YouTubeTranscriptFailureReason, 'no_captions' | 'timeout'> {
    const normalizedStatus = (status || '').toUpperCase();
    const reason = (reasonText || '').toLowerCase();

    if (
        normalizedStatus === 'LOGIN_REQUIRED' &&
        /(bot|unusual|sign in|confirm you|cookies)/i.test(reason)
    ) {
        return 'blocked';
    }
    if (
        (normalizedStatus === 'UNPLAYABLE' || normalizedStatus === 'ERROR') &&
        /(bot|reload|unavailable from this|automated|blocked)/i.test(reason)
    ) {
        return 'blocked';
    }
    return 'unavailable';
}

async function queryInnerTubePlayer(
    profile: InnerTubeClientProfile,
    videoId: string,
    overallSignal: AbortSignal,
    visitorData?: string
): Promise<{
    httpStatus: number;
    playabilityStatus: string;
    reasonText: string;
    tracks: CaptionTrack[];
    visitorData?: string;
    failureReason?: YouTubeTranscriptFailureReason;
}> {
    const callSignal = combineAbortSignals(AbortSignal.timeout(PER_CLIENT_TIMEOUT_MS), overallSignal);
    const headers: Record<string, string> = {
        'content-type': 'application/json',
        'user-agent': profile.userAgent,
        origin: 'https://www.youtube.com',
        'x-youtube-client-name': profile.clientId,
        'x-youtube-client-version': profile.clientVersion,
        'accept-language': 'en-US,en;q=0.9',
    };
    if (visitorData) {
        headers['x-goog-visitor-id'] = visitorData;
    }

    const clientPayload = visitorData ? { ...profile.client, visitorData } : profile.client;
    const response = await globalThis.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers,
        body: JSON.stringify({
            context: { client: clientPayload },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
        }),
        signal: callSignal,
    });

    const httpStatus = response.status;
    if (httpStatus === 403 || httpStatus === 429) {
        return {
            httpStatus,
            playabilityStatus: 'HTTP_ERROR',
            reasonText: `http_${httpStatus}`,
            tracks: [],
            failureReason: 'blocked',
        };
    }

    if (!response.ok) {
        return {
            httpStatus,
            playabilityStatus: 'HTTP_ERROR',
            reasonText: `http_${httpStatus}`,
            tracks: [],
            failureReason: 'unavailable',
        };
    }

    const data: any = await response.json();
    const playabilityStatus = String(data?.playabilityStatus?.status || 'UNKNOWN');
    const reasonText = String(data?.playabilityStatus?.reason || '');
    const nextVisitorData =
        typeof data?.responseContext?.visitorData === 'string' && data.responseContext.visitorData
            ? data.responseContext.visitorData
            : undefined;
    const tracks: CaptionTrack[] = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];

    if (playabilityStatus === 'OK') {
        if (!Array.isArray(tracks) || tracks.length === 0) {
            return {
                httpStatus,
                playabilityStatus,
                reasonText: 'empty_caption_tracks',
                tracks: [],
                visitorData: nextVisitorData,
                failureReason: 'no_captions',
            };
        }
        return {
            httpStatus,
            playabilityStatus,
            reasonText: 'ok',
            tracks,
            visitorData: nextVisitorData,
        };
    }

    return {
        httpStatus,
        playabilityStatus,
        reasonText: reasonText || playabilityStatus,
        tracks: [],
        visitorData: nextVisitorData,
        failureReason: classifyPlayability(playabilityStatus, reasonText),
    };
}

function isAbortError(err: unknown): boolean {
    return (
        err instanceof Error &&
        (err.name === 'AbortError' || err.name === 'TimeoutError' || /aborted|timed out/i.test(err.message))
    );
}

/**
 * Resolves YouTube captions using InnerTube (ANDROID -> IOS -> WEB) with a watch-page last resort.
 * Bounded by a 10s overall budget and 3s per-client timeout.
 */
export async function fetchYouTubeTranscriptText(
    videoId: string,
    budgetSignal?: AbortSignal
): Promise<YouTubeTranscriptResult> {
    if (budgetSignal?.aborted) {
        return { ok: false, reason: 'timeout' };
    }

    const startedAt = Date.now();
    const overallSignal = combineAbortSignals(
        AbortSignal.timeout(YOUTUBE_TRANSCRIPT_TIMEOUT_MS),
        budgetSignal
    );

    const observedReasons: YouTubeTranscriptFailureReason[] = [];

    for (const profile of INNERTUBE_CLIENTS) {
        if (overallSignal.aborted) {
            return { ok: false, reason: 'timeout' };
        }

        try {
            let playerRes = await queryInnerTubePlayer(profile, videoId, overallSignal);
            console.log(
                `[YT] client=${profile.source} http=${playerRes.httpStatus} playability=${playerRes.playabilityStatus} reason=${playerRes.reasonText} tracks=${playerRes.tracks.length}`
            );

            // Retry once with visitorData on the same client if playability wasn't OK / had no tracks
            if (playerRes.failureReason && playerRes.visitorData && !overallSignal.aborted) {
                playerRes = await queryInnerTubePlayer(profile, videoId, overallSignal, playerRes.visitorData);
                console.log(
                    `[YT] client=${profile.source} (visitorRetry) http=${playerRes.httpStatus} playability=${playerRes.playabilityStatus} reason=${playerRes.reasonText} tracks=${playerRes.tracks.length}`
                );
            }

            if (playerRes.failureReason) {
                observedReasons.push(playerRes.failureReason);
                if (playerRes.failureReason === 'no_captions') {
                    // Video is playable and explicitly reports 0 caption tracks
                    return { ok: false, reason: 'no_captions' };
                }
                continue;
            }

            const selected = selectCaptionTrack(playerRes.tracks);
            if (!selected) {
                observedReasons.push('no_captions');
                return { ok: false, reason: 'no_captions' };
            }

            const trackSignal = combineAbortSignals(
                AbortSignal.timeout(PER_CLIENT_TIMEOUT_MS),
                overallSignal
            );
            const trackRes = await globalThis.fetch(selected.baseUrl, {
                headers: {
                    'user-agent': profile.userAgent,
                    'accept-language': 'en-US,en;q=0.9',
                },
                signal: trackSignal,
            });

            if (!trackRes.ok) {
                console.warn(`[YT] client=${profile.source} caption track HTTP ${trackRes.status}`);
                observedReasons.push(trackRes.status === 403 || trackRes.status === 429 ? 'blocked' : 'unavailable');
                continue;
            }

            const xml = await trackRes.text();
            const parsed = parseCaptionXml(xml);
            if (parsed) {
                return {
                    ok: true,
                    text: parsed.text,
                    segmentCount: parsed.segmentCount,
                    source: profile.source,
                };
            }

            console.warn(`[YT] client=${profile.source} empty or HTML caption response`);
            observedReasons.push('blocked');
        } catch (err: any) {
            if (overallSignal.aborted) {
                return { ok: false, reason: 'timeout' };
            }
            if (isAbortError(err)) {
                console.warn(`[YT] client=${profile.source} timed out`);
                observedReasons.push('timeout');
            } else {
                console.warn(`[YT] client=${profile.source} error:`, err?.message || err);
                observedReasons.push('unavailable');
            }
        }
    }

    if (overallSignal.aborted) {
        return { ok: false, reason: 'timeout' };
    }

    // Last resort: youtube-transcript watch-page scraper only if budget remains
    const elapsed = Date.now() - startedAt;
    if (elapsed < YOUTUBE_TRANSCRIPT_TIMEOUT_MS - 500) {
        const boundedFetch: typeof globalThis.fetch = (input, init) => {
            const perCallSignal = combineAbortSignals(
                AbortSignal.timeout(PER_CLIENT_TIMEOUT_MS),
                overallSignal
            );
            const mergedSignal = combineAbortSignals(perCallSignal, init?.signal ?? undefined);
            return globalThis.fetch(input, { ...init, signal: mergedSignal });
        };

        try {
            const segments = await YoutubeTranscript.fetchTranscript(videoId, { fetch: boundedFetch });
            if (Array.isArray(segments) && segments.length > 0) {
                const lines: string[] = [];
                for (const seg of segments) {
                    const clean = decodeHtmlEntities(String(seg?.text ?? ''));
                    if (!clean) continue;
                    const ts = typeof seg?.offset === 'number' ? `[${formatOffset(seg.offset)}] ` : '';
                    lines.push(`${ts}${clean}`);
                }
                if (lines.length > 0) {
                    console.log(`[YT] client=watch-page segments=${lines.length}`);
                    return {
                        ok: true,
                        text: lines.join('\n'),
                        segmentCount: lines.length,
                        source: 'watch-page',
                    };
                }
            }
        } catch (err: any) {
            console.warn('[YT] client=watch-page failed:', err?.message || err);
        }
    }

    if (overallSignal.aborted) {
        return { ok: false, reason: 'timeout' };
    }
    if (observedReasons.includes('no_captions')) {
        return { ok: false, reason: 'no_captions' };
    }
    if (observedReasons.includes('blocked')) {
        return { ok: false, reason: 'blocked' };
    }
    if (observedReasons.includes('timeout') && !observedReasons.includes('unavailable')) {
        return { ok: false, reason: 'timeout' };
    }
    return { ok: false, reason: 'unavailable' };
}
