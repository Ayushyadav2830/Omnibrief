import { Pool, type QueryResult, type QueryResultRow } from 'pg';

const globalForPg = globalThis as typeof globalThis & {
    __omniBriefPgPool?: Pool;
};

function getConnectionString(): string {
    const isTest = process.env.NODE_ENV === 'test';
    const url = isTest
        ? process.env.TEST_DATABASE_URL || process.env.DATABASE_URL
        : process.env.DATABASE_URL;

    if (!url || !url.trim()) {
        throw new Error(
            isTest
                ? 'TEST_DATABASE_URL or DATABASE_URL is not configured.'
                : 'DATABASE_URL is not configured.'
        );
    }

    return url;
}

export function getPool(): Pool {
    if (!globalForPg.__omniBriefPgPool) {
        const pool = new Pool({
            connectionString: getConnectionString(),
            max: 3,
            idleTimeoutMillis: 10_000,
            connectionTimeoutMillis: 10_000,
            allowExitOnIdle: true,
        });

        pool.on('error', () => {
            console.error('PostgreSQL pool error occurred');
        });

        globalForPg.__omniBriefPgPool = pool;
    }

    return globalForPg.__omniBriefPgPool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
): Promise<QueryResult<T>> {
    return getPool().query<T>(text, params);
}

export async function closePool(): Promise<void> {
    if (globalForPg.__omniBriefPgPool) {
        const pool = globalForPg.__omniBriefPgPool;
        globalForPg.__omniBriefPgPool = undefined;
        await pool.end();
    }
}
