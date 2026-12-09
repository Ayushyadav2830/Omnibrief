import { NextRequest, NextResponse } from 'next/server';
import { writeFile, mkdir, unlink } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { getAuthUser } from '@/lib/auth';
import { saveSummary } from '@/lib/database';
import { processFileWithAI } from '@/lib/file-processing';
import { checkRateLimit, getClientIp, createRateLimitResponse } from '@/lib/rate-limit';
import { createProcessingBudget, isProcessingAbort } from '@/lib/processing-budget';

export const runtime = 'nodejs';
export const maxDuration = 60;

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
const ALLOWED_MIME_PREFIXES = ['text/', 'audio/', 'video/', 'image/'];
const ALLOWED_EXTENSIONS = new Set([
    'pdf', 'docx', 'txt', 'mp3', 'wav', 'm4a',
    'mp4', 'mov', 'avi', 'png', 'jpg', 'jpeg', 'webp', 'heic',
]);

function isAllowedUploadFile(file: File): boolean {
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const hasAllowedExt = ALLOWED_EXTENSIONS.has(ext);
    const mime = (file.type || '').toLowerCase();
    const hasAllowedMime =
        ALLOWED_MIME_TYPES.has(mime) ||
        ALLOWED_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));

    if (mime && !hasAllowedMime) {
        return false;
    }
    return hasAllowedExt || hasAllowedMime;
}

export async function POST(request: NextRequest) {
    const requestId = randomUUID();
    const budget = createProcessingBudget();
    const ip = getClientIp(request);
    const rateLimit = await checkRateLimit(`upload:${ip}`, { limit: 10, windowMs: 60 * 1000 });
    if (!rateLimit.success) {
        budget.clear();
        return createRateLimitResponse(rateLimit.reset);
    }

    const startTime = Date.now();
    let filePath = '';

    try {
        // ... (auth check)
        const payload = await getAuthUser();
        if (!payload) {
            return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
        }

        const formData = await request.formData();
        const file = formData.get('file') as File;

        if (!file) {
            return NextResponse.json({ success: false, error: 'No file uploaded' }, { status: 400 });
        }

        if (file.size > MAX_FILE_BYTES) {
            return NextResponse.json(
                { success: false, error: 'File is too large. Maximum size is 4MB.' },
                { status: 413 }
            );
        }

        if (!isAllowedUploadFile(file)) {
            return NextResponse.json(
                { success: false, error: 'Unsupported file type.' },
                { status: 400 }
            );
        }

        const bytes = await file.arrayBuffer();
        if (bytes.byteLength > MAX_FILE_BYTES) {
            return NextResponse.json(
                { success: false, error: 'File is too large. Maximum size is 4MB.' },
                { status: 413 }
            );
        }
        const buffer = Buffer.from(bytes);

        // Create uploads directory (using tmpdir on serverless / Vercel)
        const uploadsDir = process.env.VERCEL || process.env.NODE_ENV === 'production'
            ? join(tmpdir(), 'uploads')
            : join(process.cwd(), 'uploads');
        await mkdir(uploadsDir, { recursive: true });

        // Save file
        const fileId = randomUUID();
        const fileExtension = file.name.split('.').pop() || '';
        const fileName = `${fileId}.${fileExtension}`;
        filePath = join(uploadsDir, fileName);
        await writeFile(filePath, buffer);

        let summaryData;
        try {
            summaryData = await processFileWithAI(filePath, file.type, file.size, uploadsDir, budget.signal);
        } finally {
            // Cleanup original file
            if (filePath) await unlink(filePath).catch(console.error);
        }

        const processingTime = Date.now() - startTime;

        // Save summary to database
        const dbEntry = {
            id: randomUUID(),
            userId: payload.userId,
            fileName: file.name,
            fileType: summaryData.fileType,
            fileSize: file.size,
            summary: summaryData.summary,
            keyPoints: summaryData.keyPoints,
            chapters: summaryData.chapters,
            speakers: summaryData.speakers,
            createdAt: new Date().toISOString(),
            processingTime,
        };

        await saveSummary(dbEntry);

        return NextResponse.json({
            success: true,
            summary: dbEntry,
        });
    } catch (error: any) {
        // Cleanup if error occurred before inner try/catch
        if (filePath) await unlink(filePath).catch(() => { });

        console.error(`[upload][${requestId}] Error:`, error);
        if (isProcessingAbort(error, budget.signal)) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'This file is taking too long to process. Please try a smaller or shorter file.',
                },
                {
                    status: 504,
                    headers: { 'Cache-Control': 'private, no-store' },
                }
            );
        }
        return NextResponse.json(
            { success: false, error: 'Failed to process file. Please try again.' },
            { status: 500 }
        );
    } finally {
        budget.clear();
    }
}
