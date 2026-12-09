import { describe, it, expect, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { consumeRateLimit, refundRateLimit } from '../lib/rate-limit';
import { closePool } from '../lib/db';

const hasTestDb = Boolean(process.env.TEST_DATABASE_URL?.trim());
if (!hasTestDb) {
    console.log('Skipping Postgres rate-limit integration tests: TEST_DATABASE_URL is not set.');
}

describe.skipIf(!hasTestDb)('PostgreSQL Atomic Rate Limiter Tests', () => {
    afterAll(async () => {
        await closePool();
    });

    it('20 concurrent consumeRateLimit calls with limit 5 allow exactly 5 and block 15', async () => {
        const key = `test:atomic:${randomUUID()}`;
        const results = await Promise.all(
            Array.from({ length: 20 }, () =>
                consumeRateLimit(key, { limit: 5, windowMs: 60_000 })
            )
        );

        const allowed = results.filter((r) => r.success);
        const blocked = results.filter((r) => !r.success);

        expect(allowed).toHaveLength(5);
        expect(blocked).toHaveLength(15);
    });

    it('resets count after the window expires', async () => {
        const key = `test:expiry:${randomUUID()}`;
        const first = await consumeRateLimit(key, { limit: 1, windowMs: 50 });
        expect(first.success).toBe(true);

        const second = await consumeRateLimit(key, { limit: 1, windowMs: 50 });
        expect(second.success).toBe(false);

        await new Promise((resolve) => setTimeout(resolve, 90));

        const third = await consumeRateLimit(key, { limit: 1, windowMs: 50 });
        expect(third.success).toBe(true);
    });

    it('refundRateLimit decrements count safely', async () => {
        const key = `test:refund:${randomUUID()}`;
        const r1 = await consumeRateLimit(key, { limit: 1, windowMs: 60_000 });
        expect(r1.success).toBe(true);

        await refundRateLimit(key);

        const r2 = await consumeRateLimit(key, { limit: 1, windowMs: 60_000 });
        expect(r2.success).toBe(true);
    });
});
