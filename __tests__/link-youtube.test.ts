import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    extractArticleFromHtml,
    isHtmlContentType,
    ArticleExtractionError,
} from '../lib/article-extractor';
import { extractYouTubeVideoId } from '../lib/youtube-transcript';

const {
    mockSaveSummary,
    mockGetAuthUser,
    mockCheckRateLimit,
    mockGenerateSummary,
    mockProcessFileWithAI,
    mockFetchTranscript,
    mockUndiciFetch,
    mockResolvePinned,
    mockCreateDispatcher,
    mockExecFile,
    mockYtdl,
    mockYtdlGetInfo,
} = vi.hoisted(() => ({
    mockSaveSummary: vi.fn(),
    mockGetAuthUser: vi.fn(),
    mockCheckRateLimit: vi.fn(),
    mockGenerateSummary: vi.fn(),
    mockProcessFileWithAI: vi.fn(),
    mockFetchTranscript: vi.fn(),
    mockUndiciFetch: vi.fn(),
    mockResolvePinned: vi.fn(),
    mockCreateDispatcher: vi.fn(),
    mockExecFile: vi.fn(),
    mockYtdl: vi.fn(),
    mockYtdlGetInfo: vi.fn(),
}));

vi.mock('@/lib/database', () => ({
    saveSummary: mockSaveSummary,
}));

vi.mock('@/lib/auth', () => ({
    getAuthUser: mockGetAuthUser,
}));

vi.mock('@/lib/rate-limit', () => ({
    checkRateLimit: mockCheckRateLimit,
    getClientIp: () => '127.0.0.1',
    createRateLimitResponse: () => new Response('Rate limited', { status: 429 }),
}));

vi.mock('@/lib/ai', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../lib/ai')>();
    return {
        ...actual,
        generateSummary: mockGenerateSummary,
    };
});

vi.mock('@/lib/file-processing', () => ({
    processFileWithAI: mockProcessFileWithAI,
}));

vi.mock('youtube-transcript', () => ({
    YoutubeTranscript: {
        fetchTranscript: mockFetchTranscript,
    },
}));

vi.mock('undici', () => ({
    fetch: mockUndiciFetch,
}));

vi.mock('@/lib/url-security', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../lib/url-security')>();
    return {
        ...actual,
        assertPublicHttpUrl: async (raw: string) => new URL(raw),
        resolvePinnedPublicHttpUrl: mockResolvePinned,
        createPinnedFetchDispatcher: mockCreateDispatcher,
    };
});

vi.mock('child_process', () => ({
    execFile: mockExecFile,
}));

vi.mock('@distube/ytdl-core', () => {
    const fn: any = mockYtdl;
    fn.getInfo = mockYtdlGetInfo;
    fn.createAgent = vi.fn();
    return { default: fn };
});

import { POST as processUrlPOST } from '../app/api/process-url/route';
import { SummaryGenerationError } from '../lib/ai';

describe('Article Extractor (lib/article-extractor.ts)', () => {
    it('extracts article body with Readability and excludes nav, ads, cookie banner, and footer', () => {
        const html = `<!doctype html>
        <html>
          <head><title>Cloud Reliability Report 2026</title></head>
          <body>
            <nav>HOME_NAV_CHROME_IGNORE_ME | Pricing | Login</nav>
            <div class="cookie-banner">We use cookies to track you. Accept All Cookies.</div>
            <div class="ad-slot">SPONSORED_AD_BUY_NOW</div>
            <main>
              <article>
                <h1>Cloud Reliability Report 2026</h1>
                <p class="byline">By Jane Doe</p>
                <p>Distributed engineering teams reduced regional outage duration by 62 percent across twelve production clusters during fiscal year 2026 through automated failover and chaos drills.</p>
                <p>Quarterly telemetry reviews confirmed mean time to recovery improved from twenty-eight minutes to eleven minutes while maintaining ninety-nine point nine five percent service availability for enterprise workloads.</p>
                <p>Architecture leads also standardized connection pooling limits and circuit breaker thresholds across all core microservices before the third quarter audit.</p>
              </article>
            </main>
            <footer>FOOTER_COPYRIGHT_CHROME_2026_IGNORE</footer>
          </body>
        </html>`;

        const result = extractArticleFromHtml(html, 'https://example.com/article');
        expect(result.method).toBe('readability');
        expect(result.title).toContain('Cloud Reliability Report 2026');
        expect(result.textContent).toContain('reduced regional outage duration by 62 percent');
        expect(result.textContent).not.toContain('HOME_NAV_CHROME_IGNORE_ME');
        expect(result.textContent).not.toContain('SPONSORED_AD_BUY_NOW');
        expect(result.textContent).not.toContain('Accept All Cookies');
        expect(result.textContent).not.toContain('FOOTER_COPYRIGHT_CHROME_2026_IGNORE');
    });

    it('rejects JS-only / login / paywall shells with ArticleExtractionError', () => {
        const jsShell = '<html><body><noscript>Please enable JavaScript to view this application.</noscript></body></html>';
        expect(() => extractArticleFromHtml(jsShell, 'https://example.com/app')).toThrow(ArticleExtractionError);
    });

    it('detects HTML content-types accurately', () => {
        expect(isHtmlContentType('text/html; charset=utf-8')).toBe(true);
        expect(isHtmlContentType('application/xhtml+xml')).toBe(true);
        expect(isHtmlContentType('application/pdf')).toBe(false);
        expect(isHtmlContentType('audio/mpeg')).toBe(false);
    });
});

describe('YouTube Video ID Parsing (lib/youtube-transcript.ts)', () => {
    it('parses watch?v=, youtu.be, shorts, embed, live and www/m variants, rejecting invalid URLs', () => {
        expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(extractYouTubeVideoId('https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=12')).toBe('dQw4w9WgXcQ');
        expect(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?si=abc')).toBe('dQw4w9WgXcQ');
        expect(extractYouTubeVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(extractYouTubeVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(extractYouTubeVideoId('https://youtube.com/live/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=short')).toBeNull();
        expect(extractYouTubeVideoId('https://example.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    });
});

describe('/api/process-url Routing & Failure Semantics', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetAuthUser.mockResolvedValue({ userId: '00000000-0000-4000-8000-000000000001', email: 'test@example.com' });
        mockCheckRateLimit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 60 });
        mockResolvePinned.mockResolvedValue({ address: '93.184.216.34', family: 4 });
        mockCreateDispatcher.mockReturnValue({ close: vi.fn().mockResolvedValue(undefined) });
    });

    it('uses transcript-first for YouTube and skips audio download when transcript is available', async () => {
        mockFetchTranscript.mockResolvedValueOnce([
            { text: 'Welcome to the architecture walkthrough.', offset: 0, duration: 2000 },
            { text: 'Today we cover distributed caching and latency targets.', offset: 2500, duration: 3000 },
        ]);
        mockGenerateSummary.mockResolvedValueOnce({
            summary: 'Walkthrough of distributed caching and latency targets.',
            keyPoints: ['Covers distributed caching', 'Discusses latency targets'],
        });

        const req = new Request('http://localhost/api/process-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
        });

        const res = await processUrlPOST(req as any);
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mockGenerateSummary).toHaveBeenCalledTimes(1);
        expect(mockExecFile).not.toHaveBeenCalled();
        expect(mockYtdl).not.toHaveBeenCalled();
        expect(mockSaveSummary).toHaveBeenCalledTimes(1);
    });

    it('returns 502 without audio fallback or saveSummary when transcript summary fails', async () => {
        mockFetchTranscript.mockResolvedValueOnce([
            { text: 'Transcript segment one for testing failure.', offset: 0, duration: 2000 },
            { text: 'Transcript segment two for testing failure.', offset: 2000, duration: 2000 },
        ]);
        mockGenerateSummary.mockRejectedValueOnce(new SummaryGenerationError());

        const req = new Request('http://localhost/api/process-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
        });

        const res = await processUrlPOST(req as any);
        expect(res.status).toBe(502);
        expect(mockExecFile).not.toHaveBeenCalled();
        expect(mockYtdl).not.toHaveBeenCalled();
        expect(mockSaveSummary).not.toHaveBeenCalled();
    });

    it('falls back to audio download when YouTube transcript is unavailable', async () => {
        mockFetchTranscript.mockRejectedValueOnce(new Error('Transcript disabled'));
        mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: any, cb?: any) => {
            if (typeof cb === 'function') cb(new Error('yt-dlp missing'));
        });
        mockYtdlGetInfo.mockRejectedValueOnce(new Error('No stream in test'));

        const req = new Request('http://localhost/api/process-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
        });

        const res = await processUrlPOST(req as any);
        expect(res.status).toBe(400);
        expect(mockYtdlGetInfo).toHaveBeenCalled();
        expect(mockSaveSummary).not.toHaveBeenCalled();
    });

    it('routes HTML responses to Readability article extraction and returns 502 without saving on summary failure', async () => {
        const html = `<html><head><title>Test Article</title></head><body><article><p>${'A detailed engineering article paragraph about systems reliability and performance testing. '.repeat(8)}</p></article></body></html>`;
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode(html));
                controller.close();
            },
        });

        mockUndiciFetch.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
            body: stream,
        });
        mockGenerateSummary.mockRejectedValueOnce(new SummaryGenerationError());

        const req = new Request('http://localhost/api/process-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: 'https://example.com/post' }),
        });

        const res = await processUrlPOST(req as any);
        expect(res.status).toBe(502);
        expect(mockProcessFileWithAI).not.toHaveBeenCalled();
        expect(mockSaveSummary).not.toHaveBeenCalled();
    });

    it('routes non-HTML PDF and media URLs through processFileWithAI', async () => {
        for (const contentType of ['application/pdf', 'audio/mpeg']) {
            vi.clearAllMocks();
            mockGetAuthUser.mockResolvedValue({ userId: '00000000-0000-4000-8000-000000000001', email: 'test@example.com' });
            mockCheckRateLimit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 60 });
            mockResolvePinned.mockResolvedValue({ address: '93.184.216.34', family: 4 });
            mockCreateDispatcher.mockReturnValue({ close: vi.fn().mockResolvedValue(undefined) });

            const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(bytes);
                    controller.close();
                },
            });
            mockUndiciFetch.mockResolvedValueOnce({
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': contentType }),
                body: stream,
            });
            mockProcessFileWithAI.mockResolvedValueOnce({
                fileType: contentType === 'application/pdf' ? 'document' : 'audio',
                summary: 'Processed binary file.',
                keyPoints: ['Point 1'],
            });

            const req = new Request('http://localhost/api/process-url', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: 'https://example.com/file' }),
            });
            const res = await processUrlPOST(req as any);
            expect(res.status).toBe(200);
            expect(mockProcessFileWithAI).toHaveBeenCalledTimes(1);
            expect(mockSaveSummary).toHaveBeenCalledTimes(1);
        }
    });
});
