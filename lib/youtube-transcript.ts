import { YoutubeTranscript } from 'youtube-transcript';
import { combineAbortSignals } from './processing-budget';

export const YOUTUBE_TRANSCRIPT_TIMEOUT_MS = 10_000;
const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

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
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

function formatOffset(offsetMs: number): string {
    const totalSec = Math.max(0, Math.floor(offsetMs / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Attempts to fetch a YouTube transcript within a bounded 10s (or remaining budget) timeout.
 * Returns null if captions/transcript are unavailable or fetch fails so the caller can fall back to audio.
 */
export async function fetchYouTubeTranscriptText(
    videoId: string,
    budgetSignal?: AbortSignal
): Promise<{ text: string; segmentCount: number } | null> {
    if (budgetSignal?.aborted) {
        return null;
    }

    const timeoutSignal = combineAbortSignals(
        AbortSignal.timeout(YOUTUBE_TRANSCRIPT_TIMEOUT_MS),
        budgetSignal
    );

    const boundedFetch: typeof globalThis.fetch = (input, init) => {
        const mergedSignal = combineAbortSignals(timeoutSignal, init?.signal ?? undefined);
        return globalThis.fetch(input, {
            ...init,
            signal: mergedSignal,
        });
    };

    try {
        const segments = await YoutubeTranscript.fetchTranscript(videoId, {
            fetch: boundedFetch,
        });

        if (!Array.isArray(segments) || segments.length === 0) {
            return null;
        }

        const lines: string[] = [];
        for (const seg of segments) {
            const clean = decodeHtmlEntities(String(seg?.text ?? ''));
            if (!clean) continue;
            const ts = typeof seg?.offset === 'number' ? `[${formatOffset(seg.offset)}] ` : '';
            lines.push(`${ts}${clean}`);
        }

        if (lines.length === 0) {
            return null;
        }

        const combined = lines.join('\n');
        if (combined.trim().length < 20) {
            return null;
        }

        return {
            text: combined,
            segmentCount: lines.length,
        };
    } catch (err: any) {
        console.warn('[URL] YouTube transcript unavailable:', err?.message || err);
        return null;
    }
}
