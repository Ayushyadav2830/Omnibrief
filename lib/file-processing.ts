
import { writeFile, unlink, stat } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegInstaller from 'ffmpeg-static';
import { extractDocument, DocumentExtractionError } from './document-processor';
import {
    generateSummary,
    generateImageSummary,
    generateMediaSummary,
    generateGroqMediaSummary,
} from './ai';
import { isProcessingAbort, ProcessingTimeoutError } from './processing-budget';
import { isDocumentExtension } from './upload-types';

// Configure ffmpeg
if (ffmpegInstaller) {
    ffmpeg.setFfmpegPath(ffmpegInstaller);
}

export const GEMINI_INLINE_MEDIA_MAX_BYTES = 12 * 1024 * 1024; // 12MB inline Gemini cap
export const MAX_WHISPER_BYTES = 24 * 1024 * 1024; // 24MB compressed Whisper cap

export class MediaProcessingError extends Error {
    status: number;
    category: 'too-large' | 'corrupt' | 'unsupported';

    constructor(
        category: 'too-large' | 'corrupt' | 'unsupported',
        message: string,
        status: number = category === 'too-large' || category === 'corrupt' ? 422 : 400
    ) {
        super(message);
        this.name = 'MediaProcessingError';
        this.category = category;
        this.status = status;
    }
}

export async function compressMedia(
    inputPath: string,
    outputPath: string,
    signal?: AbortSignal
): Promise<void> {
    if (signal?.aborted) {
        throw new ProcessingTimeoutError();
    }

    console.log(`[Processing] Starting speech MP3 conversion: ${inputPath} -> ${outputPath}`);
    return new Promise((resolve, reject) => {
        const command = ffmpeg(inputPath)
            .toFormat('mp3')
            .noVideo()
            .audioBitrate('32k') // 16kHz mono 32kbps keeps ~90 min under 24MB
            .audioFrequency(16000)
            .audioChannels(1);

        const cleanup = () => {
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
        };

        const onAbort = () => {
            try {
                command.kill('SIGKILL');
            } catch {
                // Ignore kill errors if process already exited
            }
            cleanup();
            reject(new ProcessingTimeoutError());
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        command
            .on('end', () => {
                cleanup();
                console.log('[Processing] Enhancement complete');
                resolve();
            })
            .on('error', (err) => {
                cleanup();
                if (isProcessingAbort(err, signal)) {
                    reject(new ProcessingTimeoutError());
                    return;
                }
                console.error('[Processing] Enhancement error:', err);
                reject(err);
            })
            .save(outputPath);
    });
}

export interface ProcessResult {
    summary: string;
    keyPoints: string[];
    fileType: string;
    chapters?: { time: string; title: string; description: string }[];
    speakers?: { name: string; traits: string }[];
}

export async function processFileWithAI(
    filePath: string,
    mimeType: string,
    fileSize: number,
    uploadsDir: string,
    signal?: AbortSignal
): Promise<ProcessResult> {
    let fileType = '';
    let summaryData = { summary: '', keyPoints: [] as string[] };
    let compressedFilePath = '';
    const fileId = randomUUID();

    try {
        if (isProcessingAbort(undefined, signal)) {
            throw new ProcessingTimeoutError();
        }

        const ext = filePath.split('.').pop()?.toLowerCase() || '';
        const normalizedMimeType = mimeType.split(';')[0].trim().toLowerCase();

        if (normalizedMimeType.startsWith('image/')) {
            fileType = 'image';
            const buffer = await import('fs/promises').then(fs => fs.readFile(filePath));
            if (isProcessingAbort(undefined, signal)) throw new ProcessingTimeoutError();
            const base64Image = buffer.toString('base64');
            summaryData = await generateImageSummary(base64Image, normalizedMimeType, signal);
        } else if (normalizedMimeType.startsWith('audio/') || normalizedMimeType.startsWith('video/')) {
            const isVideo = normalizedMimeType.startsWith('video/');
            fileType = isVideo ? 'video' : 'audio';

            if (isVideo || fileSize > GEMINI_INLINE_MEDIA_MAX_BYTES) {
                console.log(`Media file requires conversion/compression (${fileSize} bytes). Processing...`);
                compressedFilePath = join(uploadsDir, `${fileId}_compressed.mp3`);

                try {
                    await compressMedia(filePath, compressedFilePath, signal);
                } catch (err: any) {
                    if (isProcessingAbort(err, signal)) {
                        throw new ProcessingTimeoutError();
                    }
                    throw new MediaProcessingError(
                        'corrupt',
                        'We could not decode or process this media file. Please try another recording.'
                    );
                }
                if (isProcessingAbort(undefined, signal)) throw new ProcessingTimeoutError();

                const stats = await stat(compressedFilePath);
                console.log(`[Processing] Compressed media to ${stats.size} bytes`);

                if (stats.size < 100) {
                    throw new MediaProcessingError(
                        'corrupt',
                        'Compressed audio extraction failed (file empty).'
                    );
                }

                if (stats.size > MAX_WHISPER_BYTES) {
                    throw new MediaProcessingError(
                        'too-large',
                        'This recording is too long to process. Please upload a shorter file.'
                    );
                }

                if (isProcessingAbort(undefined, signal)) throw new ProcessingTimeoutError();
                if (isVideo && stats.size <= GEMINI_INLINE_MEDIA_MAX_BYTES) {
                    summaryData = await generateMediaSummary(compressedFilePath, 'audio/mp3', signal);
                } else {
                    summaryData = await generateGroqMediaSummary(compressedFilePath, signal);
                }
            } else {
                if (isProcessingAbort(undefined, signal)) throw new ProcessingTimeoutError();
                summaryData = await generateMediaSummary(filePath, normalizedMimeType, signal);
            }
        } else if (
            isDocumentExtension(ext) ||
            normalizedMimeType.startsWith('text/') ||
            normalizedMimeType === 'application/pdf' ||
            normalizedMimeType.includes('officedocument') ||
            normalizedMimeType.includes('oasis.opendocument') ||
            normalizedMimeType.includes('epub') ||
            normalizedMimeType.includes('rtf') ||
            normalizedMimeType.includes('json') ||
            normalizedMimeType.includes('xml')
        ) {
            fileType = 'document';
            const extraction = await extractDocument(filePath, normalizedMimeType, signal);
            const content = extraction.text;

            if (isProcessingAbort(undefined, signal)) throw new ProcessingTimeoutError();

            if (!content || content.trim().length < 30) {
                if (ext === 'pdf' || normalizedMimeType === 'application/pdf') {
                    console.log('[Processing] Scanned PDF / weak text signal detected. Routing to Multimodal PDF Vision AI...');
                    const { generatePDFVisionSummary } = await import('./ai');
                    summaryData = await generatePDFVisionSummary(filePath, signal);
                } else {
                    throw new DocumentExtractionError('empty');
                }
            } else {
                summaryData = await generateSummary(content, fileType, signal);
            }
        } else {
            throw new DocumentExtractionError('unsupported');
        }

        return {
            ...summaryData,
            fileType
        };

    } finally {
        // We do NOT delete the input file here, caller handles that
        if (compressedFilePath) {
            await unlink(compressedFilePath).catch(console.error);
        }
    }
}
