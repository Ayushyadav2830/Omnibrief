import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import { User, Summary, LoginAttempt } from '@/types';

let inMemoryUsers: User[] = [];
let inMemorySummaries: Summary[] = [];
let inMemoryLoginAttempts: LoginAttempt[] = [];
let isInMemoryFallback = false;
let userWriteQueue: Promise<void> = Promise.resolve();

export class DuplicateEmailError extends Error {
    readonly code = 'P2002';
    constructor() {
        super('Email already exists');
        this.name = 'DuplicateEmailError';
    }
}

function getDataDir(): string {
    if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
        return path.join(os.tmpdir(), 'omnibrief-data');
    }
    return path.join(process.cwd(), 'data');
}

function getUsersFile() {
    return path.join(getDataDir(), 'users.json');
}

function getSummariesFile() {
    return path.join(getDataDir(), 'summaries.json');
}

function getLoginAttemptsFile() {
    return path.join(getDataDir(), 'login-attempts.json');
}

async function ensureDataDir() {
    const dir = getDataDir();
    try {
        await fs.access(dir);
    } catch {
        try {
            await fs.mkdir(dir, { recursive: true });
        } catch {
            isInMemoryFallback = true;
        }
    }
}

// User operations
export async function getUsers(): Promise<User[]> {
    if (isInMemoryFallback) return inMemoryUsers;
    await ensureDataDir();
    try {
        const usersFile = getUsersFile();
        const data = await fs.readFile(usersFile, 'utf-8');
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed)) {
            inMemoryUsers = parsed;
            return parsed;
        }
        return inMemoryUsers;
    } catch {
        try {
            const localFile = path.join(process.cwd(), 'data', 'users.json');
            const localData = await fs.readFile(localFile, 'utf-8');
            inMemoryUsers = JSON.parse(localData);
            return inMemoryUsers;
        } catch {
            return inMemoryUsers;
        }
    }
}

export async function saveUser(user: User): Promise<void> {
    const normalizedEmail = user.email.trim().toLowerCase();
    const run = userWriteQueue.then(async () => {
        const users = await getUsers();
        if (users.some((u) => u.email.trim().toLowerCase() === normalizedEmail)) {
            throw new DuplicateEmailError();
        }
        const normalizedUser: User = { ...user, email: normalizedEmail };
        users.push(normalizedUser);
        inMemoryUsers = users;
        await ensureDataDir();
        try {
            await fs.writeFile(getUsersFile(), JSON.stringify(users, null, 2));
        } catch (e) {
            console.warn('Failed writing user to filesystem, using in-memory store:', e);
            isInMemoryFallback = true;
        }
    });

    // Keep queue alive even if a write fails with DuplicateEmailError
    userWriteQueue = run.catch(() => {});
    return run;
}

export async function findUserByEmail(email: string): Promise<User | null> {
    const normalizedEmail = email.trim().toLowerCase();
    const users = await getUsers();
    return users.find(u => u.email.trim().toLowerCase() === normalizedEmail) || null;
}

export async function findUserById(id: string): Promise<User | null> {
    const users = await getUsers();
    return users.find(u => u.id === id) || null;
}

// Summary operations
export async function getSummaries(): Promise<Summary[]> {
    if (isInMemoryFallback) return inMemorySummaries;
    await ensureDataDir();
    try {
        const data = await fs.readFile(getSummariesFile(), 'utf-8');
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed)) {
            inMemorySummaries = parsed;
            return parsed;
        }
        return inMemorySummaries;
    } catch {
        try {
            const localFile = path.join(process.cwd(), 'data', 'summaries.json');
            const localData = await fs.readFile(localFile, 'utf-8');
            inMemorySummaries = JSON.parse(localData);
            return inMemorySummaries;
        } catch {
            return inMemorySummaries;
        }
    }
}

export async function saveSummary(summary: Summary): Promise<void> {
    const summaries = await getSummaries();
    summaries.push(summary);
    inMemorySummaries = summaries;
    await ensureDataDir();
    try {
        await fs.writeFile(getSummariesFile(), JSON.stringify(summaries, null, 2));
    } catch (e) {
        console.warn('Failed writing summary to filesystem, using in-memory store:', e);
        isInMemoryFallback = true;
    }
}

export async function getUserSummaries(userId: string): Promise<Summary[]> {
    const summaries = await getSummaries();
    return summaries.filter(s => s.userId === userId).sort((a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
}

export async function getSummaryById(id: string): Promise<Summary | null> {
    const summaries = await getSummaries();
    return summaries.find(s => s.id === id) || null;
}

export async function deleteSummary(id: string, userId: string): Promise<boolean> {
    const summaries = await getSummaries();
    const index = summaries.findIndex(s => s.id === id && s.userId === userId);

    if (index === -1) return false;

    summaries.splice(index, 1);
    inMemorySummaries = summaries;
    try {
        await fs.writeFile(getSummariesFile(), JSON.stringify(summaries, null, 2));
    } catch (e) {
        isInMemoryFallback = true;
    }
    return true;
}

// LoginAttempt operations (DB-backed sliding window rate limiting)
export async function getLoginAttempts(): Promise<LoginAttempt[]> {
    if (isInMemoryFallback) return inMemoryLoginAttempts;
    await ensureDataDir();
    try {
        const data = await fs.readFile(getLoginAttemptsFile(), 'utf-8');
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed)) {
            inMemoryLoginAttempts = parsed;
            return parsed;
        }
        return inMemoryLoginAttempts;
    } catch {
        return inMemoryLoginAttempts;
    }
}

export async function recordLoginAttempt(
    attempt: Omit<LoginAttempt, 'id' | 'createdAt'>
): Promise<void> {
    let attempts = await getLoginAttempts();
    const now = Date.now();

    attempts.push({
        id: randomUUID(),
        ip: attempt.ip,
        email: attempt.email,
        success: attempt.success,
        createdAt: new Date(now).toISOString(),
    });

    // Opportunistic cleanup (~1% of requests): delete rows older than 24 hours
    if (Math.random() < 0.01) {
        const cutoff = now - 24 * 60 * 60 * 1000;
        attempts = attempts.filter((a) => new Date(a.createdAt).getTime() >= cutoff);
    }

    inMemoryLoginAttempts = attempts;
    await ensureDataDir();
    try {
        await fs.writeFile(getLoginAttemptsFile(), JSON.stringify(attempts, null, 2));
    } catch (e) {
        console.warn('Failed writing login attempts to filesystem, using in-memory store:', e);
        isInMemoryFallback = true;
    }
}

export async function countRecentFailedLoginAttempts(
    ip: string,
    email: string,
    windowMs = 15 * 60 * 1000
): Promise<{
    ipFailures: number;
    emailFailures: number;
    retryAfterSeconds: number;
}> {
    const attempts = await getLoginAttempts();
    const now = Date.now();
    const windowStart = now - windowMs;

    let ipFailures = 0;
    let emailFailures = 0;
    let oldestRelevantMs = now;

    for (const attempt of attempts) {
        if (attempt.success) continue;
        const ts = new Date(attempt.createdAt).getTime();
        if (ts < windowStart) continue;

        if (attempt.ip === ip) {
            ipFailures += 1;
            if (ts < oldestRelevantMs) oldestRelevantMs = ts;
        }
        if (attempt.email === email) {
            emailFailures += 1;
            if (ts < oldestRelevantMs) oldestRelevantMs = ts;
        }
    }

    const retryAfterSeconds = Math.max(1, Math.ceil((oldestRelevantMs + windowMs - now) / 1000));
    return { ipFailures, emailFailures, retryAfterSeconds };
}
