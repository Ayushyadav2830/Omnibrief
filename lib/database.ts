import { query } from './db';
import { User, Summary } from '../types';

export class DuplicateEmailError extends Error {
    readonly code = 'P2002';
    constructor() {
        super('Email already exists');
        this.name = 'DuplicateEmailError';
    }
}

interface UserRow {
    id: string;
    email: string;
    name: string;
    password_hash: string;
    created_at: Date | string;
}

interface SummaryRow {
    id: string;
    user_id: string;
    file_name: string;
    file_type: string;
    file_size: string | number;
    summary: string;
    key_points: string[] | null;
    chapters: { time: string; title: string; description: string }[] | null;
    speakers: { name: string; traits: string }[] | null;
    created_at: Date | string;
    processing_time: number;
}

function mapUserRow(row: UserRow): User {
    return {
        id: row.id,
        email: row.email,
        name: row.name,
        password: row.password_hash,
        createdAt: new Date(row.created_at).toISOString(),
    };
}

function mapSummaryRow(row: SummaryRow): Summary {
    return {
        id: row.id,
        userId: row.user_id,
        fileName: row.file_name,
        fileType: row.file_type,
        fileSize: Number(row.file_size),
        summary: row.summary,
        keyPoints: Array.isArray(row.key_points) ? row.key_points : [],
        chapters: row.chapters ?? undefined,
        speakers: row.speakers ?? undefined,
        createdAt: new Date(row.created_at).toISOString(),
        processingTime: Number(row.processing_time),
    };
}

export async function saveUser(user: User): Promise<void> {
    const normalizedEmail = user.email.trim().toLowerCase();
    try {
        await query(
            `INSERT INTO users (id, email, name, password_hash, created_at)
             VALUES ($1, lower($2), $3, $4, $5)`,
            [user.id, normalizedEmail, user.name, user.password, user.createdAt]
        );
    } catch (error: any) {
        if (error?.code === '23505') {
            throw new DuplicateEmailError();
        }
        throw error;
    }
}

export async function findUserByEmail(email: string): Promise<User | null> {
    const normalizedEmail = email.trim().toLowerCase();
    const res = await query<UserRow>(
        `SELECT id, email, name, password_hash, created_at
         FROM users
         WHERE lower(email) = lower($1)
         LIMIT 1`,
        [normalizedEmail]
    );
    if (res.rows.length === 0) return null;
    return mapUserRow(res.rows[0]);
}

export async function findUserById(id: string): Promise<User | null> {
    try {
        const res = await query<UserRow>(
            `SELECT id, email, name, password_hash, created_at
             FROM users
             WHERE id = $1
             LIMIT 1`,
            [id]
        );
        if (res.rows.length === 0) return null;
        return mapUserRow(res.rows[0]);
    } catch (error: any) {
        if (error?.code === '22P02') {
            return null;
        }
        throw error;
    }
}

export async function saveSummary(summary: Summary): Promise<void> {
    await query(
        `INSERT INTO summaries (
            id, user_id, file_name, file_type, file_size,
            summary, key_points, chapters, speakers, created_at, processing_time
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11)`,
        [
            summary.id,
            summary.userId,
            summary.fileName,
            summary.fileType,
            summary.fileSize,
            summary.summary,
            JSON.stringify(summary.keyPoints ?? []),
            summary.chapters ? JSON.stringify(summary.chapters) : null,
            summary.speakers ? JSON.stringify(summary.speakers) : null,
            summary.createdAt,
            summary.processingTime,
        ]
    );
}

export async function getUserSummaries(userId: string): Promise<Summary[]> {
    try {
        const res = await query<SummaryRow>(
            `SELECT id, user_id, file_name, file_type, file_size,
                    summary, key_points, chapters, speakers, created_at, processing_time
             FROM summaries
             WHERE user_id = $1
             ORDER BY created_at DESC`,
            [userId]
        );
        return res.rows.map(mapSummaryRow);
    } catch (error: any) {
        if (error?.code === '22P02') {
            return [];
        }
        throw error;
    }
}

export async function deleteSummary(id: string, userId: string): Promise<boolean> {
    try {
        const res = await query(
            `DELETE FROM summaries WHERE id = $1 AND user_id = $2`,
            [id, userId]
        );
        return (res.rowCount ?? 0) > 0;
    } catch (error: any) {
        if (error?.code === '22P02') {
            return false;
        }
        throw error;
    }
}
