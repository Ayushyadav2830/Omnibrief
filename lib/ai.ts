import Groq from 'groq-sdk';
import fs from 'fs';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { z } from 'zod';
import { combineAbortSignals, isProcessingAbort, ProcessingTimeoutError } from './processing-budget';
import { DocumentExtractionError } from './document-processor';
import {
    buildDocumentContext,
    detectDocumentType,
    getAdaptiveSummarySpec,
    normalizeDocumentText,
    type AdaptiveSummarySpec,
    type DocumentType,
} from './document-context';

const MAX_PDF_VISION_BYTES = 10 * 1024 * 1024;

const AI_CALL_TIMEOUT_MS = 20_000;
const TEXT_CALL_TIMEOUT_MS = 10_000;
const MAX_GROQ_TEXT_MODELS = 2;
const GENERIC_TEXT_ERROR = "We couldn't generate a summary right now. Please try again.";
const GENERIC_MEDIA_ERROR = "We couldn't process this media file right now. Please try again.";
const GENERIC_IMAGE_ERROR = "We couldn't analyze this image right now. Please try again.";

export class SummaryGenerationError extends Error {
    constructor(message: string = GENERIC_TEXT_ERROR) {
        super(message);
        this.name = 'SummaryGenerationError';
    }
}

// Initialize AI Clients
const groq = new Groq({
    apiKey: process.env.GROQ_API_KEY || '',
    timeout: AI_CALL_TIMEOUT_MS,
    maxRetries: 1,
});

const genAI = new GoogleGenerativeAI(process.env.GOOGLE_AI_API_KEY || '');

// Model Candidate Lists for Auto-Fallback
const TEXT_MODELS = [
    'openai/gpt-oss-20b',
    'llama-3.3-70b-versatile',
    'qwen/qwen3.6-27b'
];

// Groq has no active vision models — image analysis uses Gemini only
const VISION_MODELS_GROQ: string[] = [];

const AUDIO_MODEL_GROQ = 'whisper-large-v3-turbo';
const MEDIA_MODEL_GEMINI = 'gemini-3.6-flash'; // primary active model for text, images, docs, and media

export interface AISummaryResult {
    summary: string;
    keyPoints: string[];
    chapters?: { time: string; title: string; description: string }[];
    speakers?: { name: string; traits: string }[];
}

async function createGroqChatCompletion(
    prompt: string,
    jsonMode: boolean = true,
    signal?: AbortSignal,
    perCallTimeoutMs: number = AI_CALL_TIMEOUT_MS,
    maxModels: number = TEXT_MODELS.length
): Promise<string> {
    let lastError: any = null;

    for (const model of TEXT_MODELS.slice(0, maxModels)) {
        if (signal?.aborted) {
            throw new ProcessingTimeoutError();
        }
        const callSignal = combineAbortSignals(AbortSignal.timeout(perCallTimeoutMs), signal);
        try {
            const options: any = {
                messages: [{ role: 'user', content: prompt }],
                model: model,
                temperature: 0.4,
                max_tokens: 1800,
            };
            if (model.includes('gpt-oss')) {
                options.reasoning_effort = 'low';
            }
            if (jsonMode) {
                options.response_format = { type: 'json_object' };
            }
            const completion = await groq.chat.completions.create(options, { signal: callSignal });
            const content = completion.choices[0]?.message?.content;
            if (content) return content;
        } catch (error: any) {
            if (isProcessingAbort(error, signal)) {
                throw error;
            }
            console.warn(`Groq model ${model} failed:`, error?.message || error);
            lastError = error;
            continue;
        }
    }
    throw lastError || new Error('All Groq text models failed');
}

const documentSummarySchema = z.object({
    summary: z.string().trim().min(1, 'Summary is required').max(6000, 'Summary is oversized'),
    keyPoints: z.array(z.string().trim().min(1)).min(1).max(10),
    chapters: z.array(z.object({
        time: z.string(),
        title: z.string(),
        description: z.string(),
    })).optional(),
    speakers: z.array(z.object({
        name: z.string(),
        traits: z.string(),
    })).optional(),
});

const DOC_TYPE_GUIDANCE: Record<DocumentType, string> = {
    contract: 'Focus on parties, effective/expiration dates, payment terms, key obligations, renewal/termination clauses, and explicitly stated liabilities or risks.',
    invoice: 'Focus on vendor/buyer names, invoice number, issue/due dates, line-item totals, taxes, and total amount due.',
    'research-paper': 'Focus on research question/hypothesis, methodology/dataset, key quantitative findings, and conclusions/limitations.',
    report: 'Focus on scope/period, core metrics and findings, comparisons, and stated recommendations or risks.',
    'meeting-notes': 'Focus on meeting purpose, attendees, key decisions made, and explicit action items with owners and deadlines if stated.',
    article: 'Focus on the central thesis, supporting facts/figures, named sources, and main takeaway.',
    transcript: 'Focus on participants, main topics discussed, key statements/decisions, and any explicit follow-ups.',
    certificate: 'Focus on recipient name, issuing authority, credential/award title, issue/expiration dates, and IDs if present.',
    general: 'Focus on the core purpose, main facts, figures, named entities, decisions, and conclusions.',
};

export function buildDocumentSummaryPrompt(
    context: string,
    fileType: string,
    docType: DocumentType,
    spec: AdaptiveSummarySpec
): string {
    return `Task: Summarize the following ${fileType} (detected document type: ${docType}) for a busy professional.
Type-specific guidance: ${DOC_TYPE_GUIDANCE[docType]}

Requirements:
1. Executive Summary: Write a clear, well-structured ${spec.summaryWords} word executive summary proportional to the source length.
2. Key Points: Provide ${spec.minKeyPoints}-${spec.maxKeyPoints} concise bullet points capturing exact numbers, dates, names, and decisions from the source.
3. Grounding: For any expected detail not present in the source, write "not stated" — never invent or extrapolate facts.
4. Action Items & Risks: Include action items or risks only if they explicitly appear in the source text.
5. Language: Write in the same language as the source document; if the source is mixed-language, write in English.
6. Output: Return strictly valid JSON only. No markdown code fences, no commentary, no extra keys.

Content:
${context}

Response Format (JSON only):
{
  "summary": "${spec.summaryWords} word executive summary...",
  "keyPoints": ["Key point 1", "..."]
}`;
}

function stripAndExtractJson(rawText: string): string {
    const trimmed = rawText.replace(/```(?:json)?\s*|\s*```/gi, '').trim();
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        return trimmed.slice(firstBrace, lastBrace + 1);
    }
    return trimmed;
}

export function parseValidatedDocumentSummary(rawText: string): AISummaryResult {
    const jsonCandidate = stripAndExtractJson(rawText);
    const parsed = JSON.parse(jsonCandidate);
    const validated = documentSummarySchema.parse(parsed);
    return {
        summary: validated.summary,
        keyPoints: validated.keyPoints,
        ...(validated.chapters ? { chapters: validated.chapters } : {}),
        ...(validated.speakers ? { speakers: validated.speakers } : {}),
    };
}

async function requestDocumentSummaryRaw(
    prompt: string,
    jsonMode: boolean,
    signal?: AbortSignal,
    allowGeminiFallback: boolean = true
): Promise<string> {
    try {
        return await createGroqChatCompletion(
            prompt,
            jsonMode,
            signal,
            TEXT_CALL_TIMEOUT_MS,
            MAX_GROQ_TEXT_MODELS
        );
    } catch (groqError: any) {
        if (isProcessingAbort(groqError, signal)) {
            throw groqError;
        }
        console.warn('[AI] Groq text summary failed, checking Gemini fallback:', groqError?.message || groqError);
    }

    const apiKey = process.env.GOOGLE_AI_API_KEY;
    if (allowGeminiFallback && apiKey && apiKey !== 'your_gemini_api_key_here') {
        try {
            console.log('[AI] Falling back to Gemini for document text summary...');
            const geminiSignal = combineAbortSignals(AbortSignal.timeout(TEXT_CALL_TIMEOUT_MS), signal);
            const model = genAI.getGenerativeModel(
                { model: MEDIA_MODEL_GEMINI },
                { timeout: TEXT_CALL_TIMEOUT_MS }
            );
            const result = await model.generateContent(prompt, { signal: geminiSignal } as any);
            const text = result.response.text();
            if (text) return text;
        } catch (geminiError: any) {
            if (isProcessingAbort(geminiError, signal)) {
                throw geminiError;
            }
            console.warn('[AI] Gemini fallback text summary failed:', geminiError?.message || geminiError);
            throw geminiError;
        }
    }

    throw new SummaryGenerationError(GENERIC_TEXT_ERROR);
}

export async function generateSummary(
    content: string,
    fileType: string,
    signal?: AbortSignal
): Promise<AISummaryResult> {
    if (signal?.aborted) {
        throw new ProcessingTimeoutError();
    }

    const normalized = normalizeDocumentText(content);
    const docType = detectDocumentType(normalized);
    const spec = getAdaptiveSummarySpec(normalized.length);
    const context = buildDocumentContext(normalized, 20_000);
    const prompt = buildDocumentSummaryPrompt(context, fileType, docType, spec);

    const parseAndEnforceCount = (rawText: string): AISummaryResult => {
        const result = parseValidatedDocumentSummary(rawText);
        if (result.keyPoints.length < spec.minKeyPoints) {
            throw new Error(`Expected at least ${spec.minKeyPoints} keyPoints, got ${result.keyPoints.length}`);
        }
        return result;
    };

    try {
        const raw = await requestDocumentSummaryRaw(prompt, true, signal, true);
        return parseAndEnforceCount(raw);
    } catch (error: any) {
        if (isProcessingAbort(error, signal)) {
            throw error;
        }
        console.error('AI text summary error or invalid JSON/schema:', error);

        try {
            console.log('[AI] Retrying document summary with strict JSON-only instruction...');
            const strictPrompt = `${prompt}\n\nCRITICAL: Output ONLY a single valid JSON object with keys "summary" (string) and "keyPoints" (array of at least ${spec.minKeyPoints} and at most ${spec.maxKeyPoints} strings). Do not include markdown fences or any text outside the JSON object.`;
            const retryRaw = await requestDocumentSummaryRaw(strictPrompt, false, signal, false);
            return parseAndEnforceCount(retryRaw);
        } catch (retryError: any) {
            if (isProcessingAbort(retryError, signal)) {
                throw retryError;
            }
            console.error('AI text summary strict JSON retry failed:', retryError);
            throw new SummaryGenerationError(GENERIC_TEXT_ERROR);
        }
    }
}

/**
 * Multimodal PDF Analysis for Scanned PDFs, Certificates & Image PDFs
 */
export async function generatePDFVisionSummary(
    filePath: string,
    signal?: AbortSignal
): Promise<AISummaryResult> {
    if (signal?.aborted) {
        throw new ProcessingTimeoutError();
    }

    const stats = await fs.promises.stat(filePath);
    if (stats.size > MAX_PDF_VISION_BYTES) {
        throw new DocumentExtractionError('scanned-too-large');
    }

    const apiKey = process.env.GOOGLE_AI_API_KEY;
    if (!apiKey || apiKey === 'your_gemini_api_key_here') {
        console.error('[AI] Scanned PDF vision skipped: Gemini API key not configured.');
        throw new DocumentExtractionError(
            'empty',
            'Unable to read this scanned PDF right now. Please try a text-based PDF.'
        );
    }

    try {
        console.log('[AI] Processing Scanned / Image PDF using Gemini Multimodal Engine...');
        const model = genAI.getGenerativeModel(
            { model: MEDIA_MODEL_GEMINI },
            { timeout: AI_CALL_TIMEOUT_MS }
        );
        const fileData = await fs.promises.readFile(filePath);

        const prompt = `
            Task: Provide a detailed professional summary of this document / PDF certificate / scanned file.
            
            Detailed Requirements:
            1. **Executive Summary**: Overview of what this document is (certificate, report, diploma, invoice, etc.), issuer details, candidate/recipient name, and main message.
            2. **Key Insights**: 5-7 critical facts, dates, scores/grades, certificate/registration IDs, or key achievements.
            
            Response Format (STRICT JSON):
            {
                "summary": "Comprehensive overview text...",
                "keyPoints": ["Insight 1", "Insight 2", ...]
            }
        `;

        const result = await model.generateContent(
            [
                prompt,
                {
                    inlineData: {
                        data: fileData.toString('base64'),
                        mimeType: 'application/pdf'
                    }
                }
            ],
            { signal } as any
        );

        const response = await result.response;
        const text = response.text();
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        const jsonStr = jsonMatch ? jsonMatch[0] : text;

        return parseAIResponse(jsonStr);
    } catch (error: any) {
        if (isProcessingAbort(error, signal)) {
            throw error;
        }
        console.error('Gemini PDF Vision analysis failed:', error);
        throw new DocumentExtractionError(
            'empty',
            'Unable to read this scanned PDF right now. Please try a text-based PDF.'
        );
    }
}

/**
 * Advanced Media Summary using Google Gemini
 * Handles Video/Audio with Speaker Identification and Smart Chapters
 */
export async function generateMediaSummary(
    filePath: string,
    mimeType: string,
    signal?: AbortSignal
): Promise<AISummaryResult> {
    if (signal?.aborted) {
        throw new ProcessingTimeoutError();
    }

    const apiKey = process.env.GOOGLE_AI_API_KEY;

    if (!apiKey || apiKey === 'your_gemini_api_key_here') {
        console.warn("[AI] Gemini Key missing. Falling back to Groq pipeline.");
        return generateGroqMediaSummary(filePath, signal);
    }

    try {
        const stats = await fs.promises.stat(filePath);
        if (stats.size > 12 * 1024 * 1024) {
            console.log('[AI] Media >12MB; skipping Gemini inline and routing directly to Whisper.');
            return generateGroqMediaSummary(filePath, signal);
        }

        const model = genAI.getGenerativeModel(
            { model: MEDIA_MODEL_GEMINI },
            { timeout: AI_CALL_TIMEOUT_MS }
        );
        const fileData = await fs.promises.readFile(filePath);

        const prompt = `
            Task: Provide an advanced professional analysis of this media file.
            
            Detailed Requirements:
            1. **Executive Summary**: A concise but comprehensive overview of the entire content (max 200 words).
            2. **Key Insights**: 5-7 high-impact points or decisions.
            3. **Smart Chapters**: Divide the content into logical sections with timestamps (e.g., 0:00 - Introduction).
            4. **Speaker Identification**: If multiple people are speaking, identify them (e.g., Speaker A, Speaker B) and describe their primary role or stance.
            
            Response Format (STRICT JSON):
            {
                "summary": "...",
                "keyPoints": ["...", "..."],
                "chapters": [{"time": "0:00", "title": "Topic Name", "description": "Brief description"}],
                "speakers": [{"name": "Speaker ID", "traits": "Role/Perspective"}]
            }
        `;

        const result = await model.generateContent(
            [
                prompt,
                {
                    inlineData: {
                        data: fileData.toString('base64'),
                        mimeType: mimeType
                    }
                }
            ],
            { signal } as any
        );

        const response = await result.response;
        const text = response.text();

        const jsonMatch = text.match(/\{[\s\S]*\}/);
        const jsonStr = jsonMatch ? jsonMatch[0] : text;

        return parseAIResponse(jsonStr);

    } catch (error: any) {
        if (isProcessingAbort(error, signal)) {
            throw error;
        }
        console.error('Gemini media analysis failed:', error);

        console.log('Falling back to Groq media analysis...');
        return generateGroqMediaSummary(filePath, signal);
    }
}

export async function generateGroqMediaSummary(
    filePath: string,
    signal?: AbortSignal
): Promise<AISummaryResult> {
    if (signal?.aborted) {
        throw new ProcessingTimeoutError();
    }

    try {
        const translation = await groq.audio.transcriptions.create(
            {
                file: fs.createReadStream(filePath),
                model: AUDIO_MODEL_GROQ,
                response_format: 'json',
                temperature: 0.0
            },
            { signal, timeout: 240_000 }
        );

        const transcript = translation.text?.trim() || '';
        console.log(`[AI] Groq ${AUDIO_MODEL_GROQ} transcribed ${transcript.length} chars`);

        if (!transcript) {
            throw new SummaryGenerationError(GENERIC_MEDIA_ERROR);
        }

        return await generateSummary(transcript, 'transcript', signal);
    } catch (error: any) {
        if (isProcessingAbort(error, signal)) {
            throw error;
        }
        if (error instanceof SummaryGenerationError) {
            throw error;
        }
        console.error('Groq media analysis failed:', error);
        throw new SummaryGenerationError(GENERIC_MEDIA_ERROR);
    }
}

export async function generateImageSummary(
    base64Image: string,
    mimeType: string,
    signal?: AbortSignal
): Promise<AISummaryResult> {
    if (signal?.aborted) {
        throw new ProcessingTimeoutError();
    }

    const imagePrompt = `Task: Provide a detailed professional analysis of this image.

Requirements:
1. Executive Summary: Describe what this image shows, its purpose, and key information (max 150 words).
2. Key Insights: 5-7 bullet points extracting the most important facts, data, labels, or details visible.

Response Format (STRICT JSON):
{
  "summary": "Comprehensive description...",
  "keyPoints": ["Insight 1", "Insight 2", ...]
}`;

    // Gemini is the only working vision API — Groq has decommissioned all vision models
    const apiKey = process.env.GOOGLE_AI_API_KEY;
    if (!apiKey || apiKey === 'your_gemini_api_key_here') {
        console.error('[AI] Image analysis skipped: Gemini API key not configured.');
        return {
            summary: GENERIC_IMAGE_ERROR,
            keyPoints: []
        };
    }

    // gemini-3.6-flash is confirmed working; others fallback in case of API changes
    const geminiModels = [
        'gemini-3.6-flash',
        MEDIA_MODEL_GEMINI,
    ];

    let lastError: any = null;
    for (const modelName of geminiModels) {
        if (signal?.aborted) {
            throw new ProcessingTimeoutError();
        }
        try {
            console.log(`[AI] Analyzing image with Gemini model: ${modelName}`);
            const model = genAI.getGenerativeModel(
                { model: modelName },
                { timeout: AI_CALL_TIMEOUT_MS }
            );
            const result = await model.generateContent(
                [
                    imagePrompt,
                    { inlineData: { data: base64Image, mimeType } }
                ],
                { signal } as any
            );
            const text = result.response.text();
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            return parseAIResponse(jsonMatch ? jsonMatch[0] : text);
        } catch (err: any) {
            if (isProcessingAbort(err, signal)) {
                throw err;
            }
            console.warn(`[AI] Gemini model ${modelName} failed:`, err?.message || err);
            lastError = err;
        }
    }

    console.error('[AI] All Gemini image analysis models failed:', lastError?.message || lastError);
    return {
        summary: GENERIC_IMAGE_ERROR,
        keyPoints: []
    };
}

function parseAIResponse(text: string): AISummaryResult {
    try {
        const cleaned = text.replace(/```json\n?|\n?```/g, '').trim();
        const parsed = JSON.parse(cleaned);
        return {
            summary: parsed.summary || 'Summary not available.',
            keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints : [],
            chapters: parsed.chapters || [],
            speakers: parsed.speakers || []
        };
    } catch (e) {
        console.error('JSON Parse Error:', e);
        return { summary: text.substring(0, 500), keyPoints: [] };
    }
}
