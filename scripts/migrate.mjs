import { readFile } from 'fs/promises';
import { join } from 'path';
import dotenv from 'dotenv';
import { Pool } from 'pg';

dotenv.config({ path: join(process.cwd(), '.env.local') });
dotenv.config();

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !databaseUrl.trim()) {
    console.error('Error: DATABASE_URL is required to run migrations.');
    process.exit(1);
}

const schemaPath = join(process.cwd(), 'db', 'schema.sql');
const pool = new Pool({ connectionString: databaseUrl });

try {
    const sql = await readFile(schemaPath, 'utf-8');
    await pool.query(sql);
    console.log('Database schema applied');
} catch (error) {
    console.error('Failed to apply database schema:', error instanceof Error ? error.message : 'Unknown error');
    process.exitCode = 1;
} finally {
    await pool.end();
}
