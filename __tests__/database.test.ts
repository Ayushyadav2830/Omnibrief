import { describe, it, expect, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import {
    saveUser,
    findUserByEmail,
    findUserById,
    saveSummary,
    getUserSummaries,
    deleteSummary,
    DuplicateEmailError,
} from '../lib/database';
import { closePool, query } from '../lib/db';

const hasTestDb = Boolean(process.env.TEST_DATABASE_URL?.trim());
if (!hasTestDb) {
    console.log('Skipping Postgres database integration tests: TEST_DATABASE_URL is not set.');
}

describe.skipIf(!hasTestDb)('PostgreSQL Database Integration Tests', () => {
    const createdUserIds: string[] = [];

    afterAll(async () => {
        if (createdUserIds.length > 0) {
            await query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]).catch(() => {});
        }
        await closePool();
    });

    it('saveUser + findUserByEmail + findUserById round-trip', async () => {
        const userId = randomUUID();
        createdUserIds.push(userId);
        const email = `RoundTrip_${Date.now()}_${randomUUID().slice(0, 8)}@Example.COM`;

        await saveUser({
            id: userId,
            name: 'Postgres Tester',
            email,
            password: 'hashed_password_sample',
            createdAt: new Date().toISOString(),
        });

        const byEmail = await findUserByEmail(`  ${email.toLowerCase()}  `);
        expect(byEmail).toBeDefined();
        expect(byEmail?.id).toBe(userId);
        expect(byEmail?.email).toBe(email.toLowerCase());
        expect(byEmail?.password).toBe('hashed_password_sample');

        const byId = await findUserById(userId);
        expect(byId?.id).toBe(userId);
        expect(await findUserById('not-a-uuid')).toBeNull();
    });

    it('rejects duplicate email and case-insensitive duplicate with DuplicateEmailError', async () => {
        const userId = randomUUID();
        createdUserIds.push(userId);
        const email = `dup_${Date.now()}_${randomUUID().slice(0, 8)}@example.com`;

        await saveUser({
            id: userId,
            name: 'First User',
            email,
            password: 'hash1',
            createdAt: new Date().toISOString(),
        });

        await expect(
            saveUser({
                id: randomUUID(),
                name: 'Second User',
                email: email.toUpperCase(),
                password: 'hash2',
                createdAt: new Date().toISOString(),
            })
        ).rejects.toBeInstanceOf(DuplicateEmailError);
    });

    it('20 concurrent saveUser calls with the same email produce 1 success and 19 DuplicateEmailError', async () => {
        const email = `race_${Date.now()}_${randomUUID().slice(0, 8)}@example.com`;

        const results = await Promise.allSettled(
            Array.from({ length: 20 }, async (_, idx) => {
                const id = randomUUID();
                await saveUser({
                    id,
                    name: `Race User ${idx}`,
                    email: idx % 2 === 0 ? email : email.toUpperCase(),
                    password: 'hash',
                    createdAt: new Date().toISOString(),
                });
                createdUserIds.push(id);
                return id;
            })
        );

        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter(
            (r): r is PromiseRejectedResult => r.status === 'rejected'
        );

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(19);
        for (const r of rejected) {
            expect(r.reason).toBeInstanceOf(DuplicateEmailError);
        }
    });

    it('summaries: save, list only owner, reject wrong-user delete, allow owner delete', async () => {
        const ownerId = randomUUID();
        const otherId = randomUUID();
        createdUserIds.push(ownerId, otherId);

        await saveUser({
            id: ownerId,
            name: 'Owner',
            email: `owner_${Date.now()}_${randomUUID().slice(0, 8)}@example.com`,
            password: 'hash',
            createdAt: new Date().toISOString(),
        });
        await saveUser({
            id: otherId,
            name: 'Other',
            email: `other_${Date.now()}_${randomUUID().slice(0, 8)}@example.com`,
            password: 'hash',
            createdAt: new Date().toISOString(),
        });

        const summaryId = randomUUID();
        await saveSummary({
            id: summaryId,
            userId: ownerId,
            fileName: 'notes.txt',
            fileType: 'document',
            fileSize: 1234,
            summary: 'Test summary content',
            keyPoints: ['Point 1', 'Point 2'],
            createdAt: new Date().toISOString(),
            processingTime: 250,
        });

        const ownerList = await getUserSummaries(ownerId);
        expect(ownerList).toHaveLength(1);
        expect(ownerList[0].id).toBe(summaryId);
        expect(ownerList[0].fileSize).toBe(1234);
        expect(ownerList[0].keyPoints).toEqual(['Point 1', 'Point 2']);

        const otherList = await getUserSummaries(otherId);
        expect(otherList).toHaveLength(0);

        expect(await deleteSummary(summaryId, otherId)).toBe(false);
        expect(await deleteSummary(summaryId, ownerId)).toBe(true);
        expect(await getUserSummaries(ownerId)).toHaveLength(0);
    });
});
