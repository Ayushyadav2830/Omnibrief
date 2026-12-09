import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockWatchPageFetch } = vi.hoisted(() => ({
    mockWatchPageFetch: vi.fn(),
}));

vi.mock('youtube-transcript', () => ({
    YoutubeTranscript: {
        fetchTranscript: mockWatchPageFetch,
    },
}));

import { fetchYouTubeTranscriptText } from '../lib/youtube-transcript';

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function textResponse(body: string, status = 200): Response {
    return new Response(body, {
        status,
        headers: { 'content-type': 'text/xml' },
    });
}

describe('InnerTube YouTube Transcript Resolver (lib/youtube-transcript.ts)', () => {
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('resolves ANDROID OK with timedtext XML format 3', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                jsonResponse({
                    playabilityStatus: { status: 'OK' },
                    captions: {
                        playerCaptionsTracklistRenderer: {
                            captionTracks: [
                                { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=es', languageCode: 'es' },
                                { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr', languageCode: 'en', kind: 'asr' },
                                { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en', languageCode: 'en' },
                            ],
                        },
                    },
                })
            )
            .mockResolvedValueOnce(
                textResponse(
                    '<?xml version="1.0" encoding="utf-8"?><timedtext format="3"><body><p t="1200" d="2160"><s>Hello</s> &amp; welcome</p><p t="65000" d="1500">Second line&#39;s text</p></body></timedtext>'
                )
            );
        globalThis.fetch = fetchMock as any;

        const res = await fetchYouTubeTranscriptText('dQw4w9WgXcQ');
        expect(res).toEqual({
            ok: true,
            source: 'innertube-android',
            segmentCount: 2,
            text: "[00:01] Hello & welcome\n[01:05] Second line's text",
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[1][0]).toBe('https://www.youtube.com/api/timedtext?v=abc&lang=en');
    });

    it('falls back from blocked ANDROID to IOS OK with legacy <transcript><text> XML', async () => {
        const fetchMock = vi
            .fn()
            // ANDROID blocked (no visitorData)
            .mockResolvedValueOnce(
                jsonResponse({
                    playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' },
                })
            )
            // IOS OK
            .mockResolvedValueOnce(
                jsonResponse({
                    playabilityStatus: { status: 'OK' },
                    captions: {
                        playerCaptionsTracklistRenderer: {
                            captionTracks: [
                                { baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en', languageCode: 'en' },
                            ],
                        },
                    },
                })
            )
            .mockResolvedValueOnce(
                textResponse('<transcript><text start="1.2" dur="2.16">Legacy caption one</text><text start="12.8" dur="2.0">Legacy caption two</text></transcript>')
            );
        globalThis.fetch = fetchMock as any;

        const res = await fetchYouTubeTranscriptText('dQw4w9WgXcQ');
        expect(res).toEqual({
            ok: true,
            source: 'innertube-ios',
            segmentCount: 2,
            text: '[00:01] Legacy caption one\n[00:12] Legacy caption two',
        });
    });

    it('returns blocked when all InnerTube clients and watch-page fail with bot blocks', async () => {
        const fetchMock = vi.fn().mockImplementation(async () =>
            jsonResponse({
                playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' },
            })
        );
        globalThis.fetch = fetchMock as any;
        mockWatchPageFetch.mockRejectedValueOnce(new Error('Bot blocked'));

        const res = await fetchYouTubeTranscriptText('dQw4w9WgXcQ');
        expect(res).toEqual({ ok: false, reason: 'blocked' });
    });

    it('returns no_captions immediately when video is playable with empty captionTracks', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(
            jsonResponse({
                playabilityStatus: { status: 'OK' },
                captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } },
            })
        );
        globalThis.fetch = fetchMock as any;

        const res = await fetchYouTubeTranscriptText('BaW_jenozKc');
        expect(res).toEqual({ ok: false, reason: 'no_captions' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(mockWatchPageFetch).not.toHaveBeenCalled();
    });

    it('tries next client when timedtext response is empty or HTML', async () => {
        const fetchMock = vi
            .fn()
            // ANDROID player OK, but track returns HTML login wall
            .mockResolvedValueOnce(
                jsonResponse({
                    playabilityStatus: { status: 'OK' },
                    captions: {
                        playerCaptionsTracklistRenderer: {
                            captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=a', languageCode: 'en' }],
                        },
                    },
                })
            )
            .mockResolvedValueOnce(textResponse('<!doctype html><html><body>Bot check</body></html>'))
            // IOS player OK and valid XML
            .mockResolvedValueOnce(
                jsonResponse({
                    playabilityStatus: { status: 'OK' },
                    captions: {
                        playerCaptionsTracklistRenderer: {
                            captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=b', languageCode: 'en' }],
                        },
                    },
                })
            )
            .mockResolvedValueOnce(textResponse('<transcript><text start="0.5" dur="1.5">Recovered on iOS</text></transcript>'));
        globalThis.fetch = fetchMock as any;

        const res = await fetchYouTubeTranscriptText('dQw4w9WgXcQ');
        expect(res).toEqual({
            ok: true,
            source: 'innertube-ios',
            segmentCount: 1,
            text: '[00:00] Recovered on iOS',
        });
    });

    it('returns timeout immediately when budget signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        const res = await fetchYouTubeTranscriptText('dQw4w9WgXcQ', controller.signal);
        expect(res).toEqual({ ok: false, reason: 'timeout' });
    });
});
