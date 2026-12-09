import { describe, it, expect } from 'vitest';
import { getClientIp } from '../lib/rate-limit';

function makeRequest(headers: Record<string, string>): Request {
    return new Request('http://localhost:3000/api/test', { headers });
}

describe('getClientIp defense-in-depth validation', () => {
    it('accepts valid IPv4', () => {
        const req = makeRequest({ 'x-forwarded-for': '203.0.113.42' });
        expect(getClientIp(req)).toBe('203.0.113.42');
    });

    it('accepts valid IPv6', () => {
        const req = makeRequest({ 'x-forwarded-for': '2001:db8::1' });
        expect(getClientIp(req)).toBe('2001:db8::1');
    });

    it('normalizes ::ffff:127.0.0.1 to 127.0.0.1', () => {
        const req = makeRequest({ 'x-forwarded-for': '::ffff:127.0.0.1' });
        expect(getClientIp(req)).toBe('127.0.0.1');
    });

    it('takes the first valid entry from multi-entry XFF', () => {
        const req = makeRequest({ 'x-forwarded-for': 'not-an-ip, 198.51.100.7, 10.0.0.1' });
        expect(getClientIp(req)).toBe('198.51.100.7');
    });

    it('falls back to 127.0.0.1 for invalid or oversized headers', () => {
        const invalid = makeRequest({
            'x-forwarded-for': 'garbage; DROP TABLE users;--',
            'x-real-ip': 'x'.repeat(65),
        });
        expect(getClientIp(invalid)).toBe('127.0.0.1');
    });
});
