import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';

const {
    mockTranscriptionsCreate,
    mockCompletionsCreate,
    mockGenerateContent,
    mockFfmpegKill,
    mockFfmpegBehavior,
    mockSaveSummary,
    mockGetAuthUser,
    mockCheckRateLimit,
} = vi.hoisted(() => ({
    mockTranscriptionsCreate: vi.fn(),
    mockCompletionsCreate: vi.fn(),
    mockGenerateContent: vi.fn(),
    mockFfmpegKill: vi.fn(),
    mockFfmpegBehavior: { mode: 'ok' as 'ok' | 'hang' | 'oversized' | 'corrupt', sizeBytes: 1024 },
    mockSaveSummary: vi.fn(),
    mockGetAuthUser: vi.fn(),
    mockCheckRateLimit: vi.fn(),
}));

vi.mock('groq-sdk', () => ({
    default: class MockGroq {
        audio = {
            transcriptions: {
                create: mockTranscriptionsCreate,
            },
        };
        chat = {
            completions: {
                create: mockCompletionsCreate,
            },
        };
    },
}));

vi.mock('@google/generative-ai', () => ({
    GoogleGenerativeAI: class MockGemini {
        getGenerativeModel() {
            return {
                generateContent: mockGenerateContent,
            };
        }
    },
}));

vi.mock('fluent-ffmpeg', () => {
    const ffmpegMock: any = () => {
        const handlers: Record<string, Function> = {};
        const cmd: any = {
            toFormat: () => cmd,
            noVideo: () => cmd,
            audioBitrate: () => cmd,
            audioFrequency: () => cmd,
            audioChannels: () => cmd,
            kill: mockFfmpegKill,
            on: (event: string, cb: Function) => {
                handlers[event] = cb;
                return cmd;
            },
            save: async (outPath: string) => {
                if (mockFfmpegBehavior.mode === 'hang') {
                    return;
                }
                if (mockFfmpegBehavior.mode === 'corrupt') {
                    handlers.error?.(new Error('ffmpeg decode failed'));
                    return;
                }
                const size = mockFfmpegBehavior.mode === 'oversized' ? 25 * 1024 * 1024 : mockFfmpegBehavior.sizeBytes;
                await fs.writeFile(outPath, Buffer.alloc(size, 1));
                handlers.end?.();
            },
        };
        return cmd;
    };
    ffmpegMock.setFfmpegPath = vi.fn();
    return { default: ffmpegMock };
});

vi.mock('ffmpeg-static', () => ({
    default: '/usr/bin/ffmpeg',
}));

vi.mock('@/lib/database', () => ({
    saveSummary: mockSaveSummary,
}));

vi.mock('@/lib/auth', () => ({
    getAuthUser: mockGetAuthUser,
}));

vi.mock('@/lib/rate-limit', () => ({
    checkRateLimit: mockCheckRateLimit,
    getClientIp: () => '127.0.0.1',
    createRateLimitResponse: () => new Response('Rate limited', { status: 429 }),
}));

import {
    processFileWithAI,
    compressMedia,
    MediaProcessingError,
    GEMINI_INLINE_MEDIA_MAX_BYTES,
    MAX_WHISPER_BYTES,
} from '../lib/file-processing';
import { SummaryGenerationError, generateGroqMediaSummary } from '../lib/ai';
import { ProcessingTimeoutError } from '../lib/processing-budget';

describe('Phase 4 Media Pipeline', () => {
    let tmpDir: string;

    beforeEach(async () => {
        vi.clearAllMocks();
        mockFfmpegBehavior.mode = 'ok';
        mockFfmpegBehavior.sizeBytes = 2048;
        process.env.GOOGLE_AI_API_KEY = 'test-gemini-key';
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'omnibrief-media-'));
    });

    it('uses whisper-large-v3-turbo and passes >15k char transcript without 15k truncation', async () => {
        const audioPath = path.join(tmpDir, 'speech.mp3');
        await fs.writeFile(audioPath, Buffer.alloc(512));

        const longTranscript = `${'Opening speech segment. '.repeat(400)}MARKER_AT_18000_CHARS ${'Closing speech segment. '.repeat(400)}`;
        expect(longTranscript.length).toBeGreaterThan(15_000);

        mockTranscriptionsCreate.mockResolvedValueOnce({ text: longTranscript });
        mockCompletionsCreate.mockResolvedValueOnce({
            choices: [
                {
                    message: {
                        content: JSON.stringify({
                            summary: 'Full transcript summary.',
                            keyPoints: ['K1', 'K2', 'K3', 'K4'],
                        }),
                    },
                },
            ],
        });

        const res = await generateGroqMediaSummary(audioPath);
        expect(res.summary).toBe('Full transcript summary.');
        expect(mockTranscriptionsCreate).toHaveBeenCalledWith(
            expect.objectContaining({ model: 'whisper-large-v3-turbo' }),
            expect.objectContaining({ timeout: 240_000 })
        );
        const promptSent = mockCompletionsCreate.mock.calls[0][0].messages[0].content as string;
        expect(promptSent).toContain('MARKER_AT_18000_CHARS');
    });

    it('routes <=12MB audio to Gemini first, and >12MB raw audio directly to Whisper without calling Gemini', async () => {
        const smallAudio = path.join(tmpDir, 'small.mp3');
        await fs.writeFile(smallAudio, Buffer.alloc(1024));

        mockGenerateContent.mockResolvedValueOnce({
            response: {
                text: () => JSON.stringify({
                    summary: 'Gemini audio summary.',
                    keyPoints: ['A1', 'A2', 'A3'],
                    chapters: [{ time: '0:00', title: 'Intro', description: 'Start' }],
                }),
            },
        });

        const smallRes = await processFileWithAI(smallAudio, 'audio/mpeg', 1024, tmpDir);
        expect(smallRes.summary).toBe('Gemini audio summary.');
        expect(mockGenerateContent).toHaveBeenCalledTimes(1);
        expect(mockTranscriptionsCreate).not.toHaveBeenCalled();

        // Now >12MB raw audio -> compress + Whisper directly, NO Gemini call
        vi.clearAllMocks();
        const bigAudio = path.join(tmpDir, 'big.mp3');
        await fs.writeFile(bigAudio, Buffer.alloc(1024)); // fake file; pass >12MB fileSize arg
        mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'Compressed speech transcript content for Whisper.' });
        mockCompletionsCreate.mockResolvedValueOnce({
            choices: [{ message: { content: JSON.stringify({ summary: 'Whisper summary.', keyPoints: ['W1'] }) } }],
        });

        const bigRes = await processFileWithAI(
            bigAudio,
            'audio/mpeg',
            GEMINI_INLINE_MEDIA_MAX_BYTES + 1,
            tmpDir
        );
        expect(bigRes.summary).toBe('Whisper summary.');
        expect(mockGenerateContent).not.toHaveBeenCalled();
        expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(1);
    });

    it('throws MediaProcessingError (422) when compressed audio exceeds 24MB', async () => {
        const bigAudio = path.join(tmpDir, 'huge.mp3');
        await fs.writeFile(bigAudio, Buffer.alloc(1024));
        mockFfmpegBehavior.mode = 'oversized';

        await expect(
            processFileWithAI(bigAudio, 'audio/mpeg', GEMINI_INLINE_MEDIA_MAX_BYTES + 1, tmpDir)
        ).rejects.toMatchObject({
            name: 'MediaProcessingError',
            status: 422,
            message: 'This recording is too long to process. Please upload a shorter file.',
        });
        expect(MAX_WHISPER_BYTES).toBe(24 * 1024 * 1024);
        expect(mockSaveSummary).not.toHaveBeenCalled();
    });

    it('throws SummaryGenerationError when Whisper returns an empty/whitespace transcript', async () => {
        const audioPath = path.join(tmpDir, 'silent.mp3');
        await fs.writeFile(audioPath, Buffer.alloc(512));
        mockTranscriptionsCreate.mockResolvedValueOnce({ text: '   \n\t  ' });

        await expect(generateGroqMediaSummary(audioPath)).rejects.toThrow(SummaryGenerationError);
        expect(mockSaveSummary).not.toHaveBeenCalled();
    });

    it('aborts cleanly during ffmpeg compression and during Whisper transcription', async () => {
        const inputPath = path.join(tmpDir, 'in.mp4');
        const outPath = path.join(tmpDir, 'out.mp3');
        await fs.writeFile(inputPath, Buffer.alloc(256));

        mockFfmpegBehavior.mode = 'hang';
        const controller = new AbortController();
        const p = compressMedia(inputPath, outPath, controller.signal);
        setTimeout(() => controller.abort(new ProcessingTimeoutError()), 20);
        await expect(p).rejects.toThrow(ProcessingTimeoutError);
        expect(mockFfmpegKill).toHaveBeenCalledWith('SIGKILL');

        const abortedCtrl = new AbortController();
        abortedCtrl.abort(new ProcessingTimeoutError());
        await expect(generateGroqMediaSummary(inputPath, abortedCtrl.signal)).rejects.toThrow(
            ProcessingTimeoutError
        );
    });

    it('converts video files to MP3 and summarizes', async () => {
        const videoPath = path.join(tmpDir, 'clip.mp4');
        await fs.writeFile(videoPath, Buffer.alloc(1024));
        mockGenerateContent.mockResolvedValueOnce({
            response: {
                text: () => JSON.stringify({ summary: 'Video summary.', keyPoints: ['V1', 'V2'] }),
            },
        });

        const res = await processFileWithAI(videoPath, 'video/mp4', 1024, tmpDir);
        expect(res.fileType).toBe('video');
        expect(res.summary).toBe('Video summary.');
    });
});
