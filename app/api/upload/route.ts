import { NextRequest, NextResponse } from 'next/server';
import { writeFile, mkdir, unlink } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { getAuthUser } from '@/lib/auth';
import { saveSummary } from '@/lib/database';
import { processFileWithAI, MediaProcessingError } from '@/lib/file-processing';
import { checkRateLimit, getClientIp, createRateLimitResponse } from '@/lib/rate-limit';
import {
    createProcessingBudget,
    isProcessingAbort,
    MEDIA_PROCESSING_BUDGET_MS,
} from '@/lib/processing-budget';
import { validateUploadFile } from '@/lib/upload-types';
import { DocumentExtractionError } from '@/lib/document-processor';
import { SummaryGenerationError } from '@/lib/ai';

export const runtime = 'nodejs';
export const maxDuration = 300;

const MEDIA_EXTENSIONS = new Set([
    'mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'webm', 'mp4', 'mov', 'avi', 'mkv',
]);

export async function POST(request: NextRequest) {
    const requestId = randomUUID();
    let budget = createProcessingBudget();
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

        const validation = validateUploadFile(file);
        if (!validation.valid) {
            return NextResponse.json(
                { success: false, error: validation.error },
                { status: validation.status }
            );
        }

        const bytes = await file.arrayBuffer();
        const postReadValidation = validateUploadFile({
            name: file.name,
            size: bytes.byteLength,
            type: file.type,
        });
        if (!postReadValidation.valid) {
            return NextResponse.json(
                { success: false, error: postReadValidation.error },
                { status: postReadValidation.status }
            );
        }
        const normalizedType = (file.type || '').split(';')[0].trim().toLowerCase();
        const fileExt = file.name.split('.').pop()?.toLowerCase() || '';
        if (
            normalizedType.startsWith('audio/') ||
            normalizedType.startsWith('video/') ||
            MEDIA_EXTENSIONS.has(fileExt)
        ) {
            budget.clear();
            budget = createProcessingBudget(MEDIA_PROCESSING_BUDGET_MS);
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
        if (error instanceof MediaProcessingError) {
            return NextResponse.json(
                { success: false, error: error.message },
                { status: error.status }
            );
        }
        if (error instanceof DocumentExtractionError) {
            const status = error.category === 'scanned-too-large' ? 413 : 400;
            return NextResponse.json(
                { success: false, error: error.message },
                { status }
            );
        }
        if (error instanceof SummaryGenerationError) {
            return NextResponse.json(
                { success: false, error: error.message },
                {
                    status: 502,
                    headers: { 'Cache-Control': 'private, no-store' },
                }
            );
        }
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
