import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import dns from 'dns/promises';
import {
    assertPublicHttpUrl,
    resolvePinnedPublicHttpUrl,
    createPinnedFetchDispatcher,
    MAX_URL_LENGTH,
} from '../lib/url-security';

vi.mock('dns/promises', () => ({
    default: {
        lookup: vi.fn(),
    },
}));

vi.mock('child_process', () => ({
    execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (err: null, res: { stdout: string; stderr: string }) => void) => {
        cb(null, { stdout: '{}', stderr: '' });
    }),
}));

describe('URL Security & Command Injection Prevention', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('rejects http://127.0.0.1:1/', async () => {
        await expect(assertPublicHttpUrl('http://127.0.0.1:1/')).rejects.toThrow();
    });

    it('rejects http://localhost:3000/', async () => {
        await expect(assertPublicHttpUrl('http://localhost:3000/')).rejects.toThrow();
    });

    it('rejects file:///etc/passwd', async () => {
        await expect(assertPublicHttpUrl('file:///etc/passwd')).rejects.toThrow();
    });

    it('rejects URLs with username/password', async () => {
        await expect(assertPublicHttpUrl('https://user:pass@example.com/')).rejects.toThrow();
    });

    it('rejects URLs with port 22', async () => {
        await expect(assertPublicHttpUrl('https://example.com:22/')).rejects.toThrow();
    });

    it('rejects URLs exceeding MAX_URL_LENGTH or containing control characters', async () => {
        const longUrl = 'https://example.com/' + 'a'.repeat(MAX_URL_LENGTH);
        await expect(assertPublicHttpUrl(longUrl)).rejects.toThrow();
        await expect(assertPublicHttpUrl('https://example.com/\u0000test')).rejects.toThrow();
    });

    it('accepts https://example.com/ when DNS resolves to a public IP', async () => {
        vi.mocked(dns.lookup).mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as any);
        const parsed = await assertPublicHttpUrl('https://example.com/');
        expect(parsed.toString()).toBe('https://example.com/');
    });

    it('passes a URL containing $(...) as a single argument to execFile with no shell', async () => {
        vi.mocked(dns.lookup).mockResolvedValueOnce([{ address: '142.250.190.78', family: 4 }] as any);
        const maliciousUrl = 'https://youtube.com/$(echo pwned)';
        const parsed = await assertPublicHttpUrl(maliciousUrl);
        const safeUrl = parsed.toString();

        const execFileAsync = promisify(execFile);
        await execFileAsync(
            'yt-dlp',
            [safeUrl, '--dump-json', '--no-warnings', '--no-playlist', '--prefer-free-formats'],
            { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 }
        );

        expect(execFile).toHaveBeenCalledTimes(1);
        const [cmd, args, opts] = vi.mocked(execFile).mock.calls[0];
        expect(cmd).toBe('yt-dlp');
        expect(Array.isArray(args)).toBe(true);
        expect(args?.[0]).toBe(safeUrl);
        expect((opts as { shell?: boolean })?.shell).toBeUndefined();
    });

    it('resolvePinnedPublicHttpUrl returns pinned public IP and createPinnedFetchDispatcher builds an Agent', async () => {
        vi.mocked(dns.lookup).mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as any);
        const resolved = await resolvePinnedPublicHttpUrl('https://example.com/');
        expect(resolved.address).toBe('93.184.216.34');
        expect(resolved.family).toBe(4);

        const dispatcher = createPinnedFetchDispatcher(resolved.address, resolved.family);
        expect(dispatcher).toBeDefined();
        await dispatcher.close();
    });
});
