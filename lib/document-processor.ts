import fs from 'fs/promises';
import { convert } from 'html-to-text';
import { OfficeParser, OfficeErrorType, type SupportedFileType } from 'officeparser';
import { isProcessingAbort, ProcessingTimeoutError } from './processing-budget';

export type DocumentExtractionCategory =
    | 'unsupported'
    | 'corrupt'
    | 'password-protected'
    | 'empty'
    | 'scanned-too-large';

const DEFAULT_CATEGORY_MESSAGES: Record<DocumentExtractionCategory, string> = {
    unsupported: 'This document format is not supported.',
    corrupt: 'This document appears to be corrupted or unreadable.',
    'password-protected': 'Password-protected documents are not supported.',
    empty: 'This document appears to be empty or contains no readable text.',
    'scanned-too-large': 'This scanned PDF is too large to analyze. Maximum size is 10MB.',
};

export class DocumentExtractionError extends Error {
    readonly category: DocumentExtractionCategory;

    constructor(category: DocumentExtractionCategory, message?: string) {
        super(message || DEFAULT_CATEGORY_MESSAGES[category]);
        this.name = 'DocumentExtractionError';
        this.category = category;
    }
}

export interface DocumentExtractionResult {
    text: string;
    metadata: {
        format: string;
        extractor: 'officeparser' | 'text' | 'html-to-text';
        pageCount?: number;
        title?: string;
        author?: string;
        charCount: number;
    };
}

const OFFICE_EXTENSIONS = new Set([
    'pdf',
    'docx',
    'pptx',
    'xlsx',
    'odt',
    'ods',
    'odp',
    'rtf',
    'epub',
]);

const TEXT_EXTENSIONS = new Set(['txt', 'csv', 'md', 'json', 'xml']);
const HTML_EXTENSIONS = new Set(['html', 'htm']);

function classifyOfficeParserError(error: unknown, signal?: AbortSignal): DocumentExtractionError {
    if (isProcessingAbort(error, signal)) {
        throw new ProcessingTimeoutError();
    }

    const officeIssue = (error as { officeIssue?: { code?: string } } | null)?.officeIssue;
    const directError = error as { code?: string; type?: string } | null;
    const code = officeIssue?.code || directError?.code || directError?.type;

    if (
        code === OfficeErrorType.PASSWORD_REQUIRED ||
        code === OfficeErrorType.PASSWORD_INCORRECT ||
        code === OfficeErrorType.DOCUMENT_DECRYPTION_FAILED
    ) {
        return new DocumentExtractionError('password-protected');
    }

    if (
        code === OfficeErrorType.EXTENSION_UNSUPPORTED ||
        code === OfficeErrorType.FORMAT_UNSUPPORTED
    ) {
        return new DocumentExtractionError('unsupported');
    }

    if (
        code === OfficeErrorType.FILE_CORRUPTED ||
        code === OfficeErrorType.ZIP_NO_ENTRIES_FOUND ||
        code === OfficeErrorType.ZIP_TRUNCATED ||
        code === OfficeErrorType.REQUIRED_PART_MISSING ||
        code === OfficeErrorType.XML_ELEMENT_LIMIT_EXCEEDED ||
        code === OfficeErrorType.ZIP_ENTRY_COUNT_LIMIT_EXCEEDED ||
        code === OfficeErrorType.ZIP_SIZE_LIMIT_EXCEEDED
    ) {
        return new DocumentExtractionError('corrupt');
    }

    const msg = error instanceof Error ? error.message.toLowerCase() : '';
    if (msg.includes('password') || msg.includes('encrypt')) {
        return new DocumentExtractionError('password-protected');
    }
    if (msg.includes('unsupported')) {
        return new DocumentExtractionError('unsupported');
    }
    return new DocumentExtractionError('corrupt');
}

export async function extractTextFromTXT(filePath: string): Promise<string> {
    try {
        return await fs.readFile(filePath, 'utf-8');
    } catch (error) {
        console.error('Error reading text file:', error);
        throw new DocumentExtractionError('corrupt');
    }
}

export async function extractTextFromHTML(filePath: string): Promise<string> {
    try {
        const html = await fs.readFile(filePath, 'utf-8');
        return convert(html, { wordwrap: 130 });
    } catch (error) {
        console.error('Error reading HTML file:', error);
        throw new DocumentExtractionError('corrupt');
    }
}

export async function extractWithOfficeParser(
    filePath: string,
    format: SupportedFileType,
    signal?: AbortSignal
): Promise<DocumentExtractionResult> {
    if (isProcessingAbort(undefined, signal)) {
        throw new ProcessingTimeoutError();
    }

    try {
        const ast = await OfficeParser.parseOffice(filePath, {
            extractAttachments: false,
            ocr: false,
            includeRawContent: false,
            fileType: format,
            ...(signal ? { abortSignal: signal } : {}),
        });

        if (isProcessingAbort(undefined, signal)) {
            throw new ProcessingTimeoutError();
        }

        const textResult = await ast.to('text', {
            textConfig: { preserveLayout: false },
            ...(signal ? { abortSignal: signal } : {}),
        });
        const text = typeof textResult?.value === 'string' ? textResult.value : '';
        const meta = ast.metadata as { pages?: number; title?: string; author?: string } | undefined;

        return {
            text,
            metadata: {
                format,
                extractor: 'officeparser',
                pageCount: typeof meta?.pages === 'number' ? meta.pages : undefined,
                title: typeof meta?.title === 'string' ? meta.title : undefined,
                author: typeof meta?.author === 'string' ? meta.author : undefined,
                charCount: text.trim().length,
            },
        };
    } catch (error) {
        if (isProcessingAbort(error, signal)) {
            throw new ProcessingTimeoutError();
        }
        console.error(`[Extractor] officeparser failed for ${format}:`, error);
        throw classifyOfficeParserError(error, signal);
    }
}

export async function extractDocument(
    filePath: string,
    mimeType: string,
    signal?: AbortSignal
): Promise<DocumentExtractionResult> {
    const type = mimeType.split(';')[0].trim().toLowerCase();
    const ext = filePath.split('.').pop()?.toLowerCase() || '';

    if (OFFICE_EXTENSIONS.has(ext) || type === 'application/pdf') {
        const format = (OFFICE_EXTENSIONS.has(ext) ? ext : 'pdf') as SupportedFileType;
        return extractWithOfficeParser(filePath, format, signal);
    }

    if (HTML_EXTENSIONS.has(ext) || type === 'text/html' || type === 'application/xhtml+xml') {
        const text = await extractTextFromHTML(filePath);
        return {
            text,
            metadata: {
                format: ext || 'html',
                extractor: 'html-to-text',
                charCount: text.trim().length,
            },
        };
    }

    if (
        TEXT_EXTENSIONS.has(ext) ||
        type === 'text/plain' ||
        type === 'text/csv' ||
        type === 'text/markdown' ||
        type === 'application/json' ||
        type === 'application/xml' ||
        type === 'text/xml'
    ) {
        const text = await extractTextFromTXT(filePath);
        return {
            text,
            metadata: {
                format: ext || 'txt',
                extractor: 'text',
                charCount: text.trim().length,
            },
        };
    }

    throw new DocumentExtractionError('unsupported');
}

export async function extractTextFromDocument(
    filePath: string,
    mimeType: string,
    signal?: AbortSignal
): Promise<string> {
    const result = await extractDocument(filePath, mimeType, signal);
    return result.text;
}
