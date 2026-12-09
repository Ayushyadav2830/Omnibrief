import dns from 'dns/promises';
import net from 'net';
import { Agent } from 'undici';

export const MAX_URL_LENGTH = 2048;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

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

export function validateUrlLengthAndChars(raw: string): void {
    if (!raw || typeof raw !== 'string') {
        throw new Error('Invalid URL input');
    }
    if (raw.length > MAX_URL_LENGTH) {
        throw new Error('URL exceeds maximum length');
    }
    if (CONTROL_CHAR_RE.test(raw)) {
        throw new Error('URL contains control characters');
    }
}

export async function resolvePinnedPublicHttpUrl(raw: string): Promise<{
    url: URL;
    address: string;
    family: 4 | 6;
}> {
    validateUrlLengthAndChars(raw);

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

    const literalFamily = net.isIP(bareHost);
    if (literalFamily === 4 || literalFamily === 6) {
        if (isBlockedIp(bareHost)) {
            throw new Error(`Blocked IP literal: ${bareHost}`);
        }
        return { url: parsed, address: bareHost, family: literalFamily };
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

    const chosen = records[0];
    const family = chosen.family === 6 ? 6 : 4;
    return { url: parsed, address: chosen.address, family };
}

export async function assertPublicHttpUrl(raw: string): Promise<URL> {
    const { url } = await resolvePinnedPublicHttpUrl(raw);
    return url;
}

export function createPinnedFetchDispatcher(address: string, family: 4 | 6): Agent {
    return new Agent({
        connect: {
            lookup: (_hostname, opts, cb) => {
                if (typeof opts === 'object' && opts !== null && opts.all) {
                    cb(null, [{ address, family }]);
                } else {
                    cb(null, address, family);
                }
            },
        },
    });
}
