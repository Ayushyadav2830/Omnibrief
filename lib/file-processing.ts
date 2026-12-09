
import { writeFile, unlink, stat } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegInstaller from 'ffmpeg-static';
import { extractDocument, DocumentExtractionError } from './document-processor';
import { generateSummary, generateImageSummary, generateMediaSummary } from './ai';
import { isProcessingAbort, ProcessingTimeoutError } from './processing-budget';
import { isDocumentExtension } from './upload-types';

// Configure ffmpeg
if (ffmpegInstaller) {
    ffmpeg.setFfmpegPath(ffmpegInstaller);
}

const MAX_GROQ_SIZE = 18 * 1024 * 1024; // 18MB (Safe limit for Gemini Inline Data)

export async function compressMedia(
    inputPath: string,
    outputPath: string,
    signal?: AbortSignal
): Promise<void> {
    if (signal?.aborted) {
        throw new ProcessingTimeoutError();
    }

    console.log(`[Processing] Starting enhancement & compression: ${inputPath} -> ${outputPath}`);
    return new Promise((resolve, reject) => {
        const command = ffmpeg(inputPath)
            .toFormat('mp3')
            .noVideo()
            // Better Audio Filters:
            // afftdn: Noise reduction
            // highpass/lowpass: Focus on human speech frequencies (approx 80Hz - 8kHz)
            // volume: Normalize volume
            .audioFilters([
                'afftdn=nf=-25', // Noise reduction
                'highpass=f=80',  // Remove low-end rumble
                'lowpass=f=8000', // Remove high-end hiss
                'loudnorm'        // Normalize loudness for consistent volume
            ])
            .audioBitrate('32k') // Lower bitrate to ensure file fits in 18MB limit (Speech is still clear)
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
            fileType = normalizedMimeType.startsWith('audio/') ? 'audio' : 'video';

            // Check size and compress if needed
            let processingPath = filePath;
            let processingMimeType = normalizedMimeType;

            // Always compress/convert videos, or if audio is too large
            if (normalizedMimeType.startsWith('video/') || fileSize > MAX_GROQ_SIZE) {
                console.log(`Media file requires optimization (${fileSize} bytes). Processing...`);
                compressedFilePath = join(uploadsDir, `${fileId}_compressed.mp3`);

                await compressMedia(filePath, compressedFilePath, signal);
                if (isProcessingAbort(undefined, signal)) throw new ProcessingTimeoutError();

                // Verify compression result
                const stats = await stat(compressedFilePath);
                console.log(`Compressed to ${stats.size} bytes`);

                if (stats.size < 100) {
                    throw new Error('Compressed audio extraction failed (file empty).');
                }

                if (stats.size > MAX_GROQ_SIZE) {
                    throw new Error('This media file is too large to process. Try a shorter recording.');
                }

                processingPath = compressedFilePath;
                processingMimeType = 'audio/mp3';
            }

            if (isProcessingAbort(undefined, signal)) throw new ProcessingTimeoutError();
            summaryData = await generateMediaSummary(processingPath, processingMimeType, signal);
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
