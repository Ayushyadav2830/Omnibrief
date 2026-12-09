import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { query } from './db';

export interface RateLimitOptions {
    limit?: number; // max requests allowed in timeframe
    windowMs?: number; // timeframe window in ms (default 60s)
}

export interface RateLimitResult {
    success: boolean;
    limit: number;
    remaining: number;
    reset: number;
}

interface RateLimitRow {
    count: number;
    window_start: Date | string;
}

function hashIdentifier(identifier: string): string {
    return createHash('sha256').update(identifier).digest('hex');
}

export async function consumeRateLimit(
    identifier: string,
    options: RateLimitOptions = {}
): Promise<RateLimitResult> {
    const limit = options.limit || 10;
    const windowMs = options.windowMs || 60 * 1000;
    const key = hashIdentifier(identifier);

    const res = await query<RateLimitRow>(
        `INSERT INTO rate_limits (key, window_start, count)
         VALUES ($1, now(), 1)
         ON CONFLICT (key) DO UPDATE SET
           count = CASE
             WHEN rate_limits.window_start <= now() - ($2::bigint * interval '1 millisecond') THEN 1
             ELSE rate_limits.count + 1
           END,
           window_start = CASE
             WHEN rate_limits.window_start <= now() - ($2::bigint * interval '1 millisecond') THEN now()
             ELSE rate_limits.window_start
           END
         RETURNING count, window_start`,
        [key, windowMs]
    );

    const row = res.rows[0];
    const count = Number(row.count);
    const windowStart = new Date(row.window_start);
    const reset = Math.ceil((windowStart.getTime() + windowMs) / 1000);

    // Opportunistic cleanup (~1% of consume calls)
    if (Math.random() < 0.01) {
        try {
            await query(`DELETE FROM rate_limits WHERE window_start < now() - interval '24 hours'`);
        } catch {
            // Cleanup failure must never fail the request
        }
    }

    return {
        success: count <= limit,
        limit,
        remaining: Math.max(0, limit - count),
        reset,
    };
}

export async function checkRateLimit(
    identifier: string,
    options: RateLimitOptions = {}
): Promise<RateLimitResult> {
    return consumeRateLimit(identifier, options);
}

export async function refundRateLimit(identifier: string): Promise<void> {
    const key = hashIdentifier(identifier);
    await query(
        `UPDATE rate_limits SET count = GREATEST(count - 1, 0) WHERE key = $1`,
        [key]
    );
}

export function getClientIp(request: NextRequest | Request): string {
    const xff = request.headers.get('x-forwarded-for');
    if (xff) {
        return xff.split(',')[0].trim();
    }
    const realIp = request.headers.get('x-real-ip');
    if (realIp) {
        return realIp.trim();
    }
    return '127.0.0.1';
}

export function createRateLimitResponse(reset: number): NextResponse {
    const retryAfterSeconds = Math.max(1, reset - Math.floor(Date.now() / 1000));
    return NextResponse.json(
        {
            error: 'Too Many Requests',
            message: `Rate limit exceeded. Please try again in ${retryAfterSeconds} seconds.`,
        },
        {
            status: 429,
            headers: {
                'Retry-After': String(retryAfterSeconds),
            },
        }
    );
}
