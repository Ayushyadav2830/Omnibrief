export const MAX_FILE_MB = 4;
export const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024;

export const DOCUMENT_OFFICE_EXTENSIONS = [
    '.pdf',
    '.docx',
    '.pptx',
    '.xlsx',
    '.odt',
    '.ods',
    '.odp',
    '.rtf',
    '.epub',
] as const;

export const DOCUMENT_TEXT_EXTENSIONS = [
    '.txt',
    '.csv',
    '.md',
    '.html',
    '.htm',
    '.json',
    '.xml',
] as const;

export const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.m4a'] as const;
export const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.avi'] as const;
export const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.heic'] as const;

export const ALLOWED_UPLOAD_FORMATS: Record<string, ReadonlySet<string>> = {
    // Office & PDF
    '.pdf': new Set(['application/pdf']),
    '.docx': new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document']),
    '.pptx': new Set(['application/vnd.openxmlformats-officedocument.presentationml.presentation']),
    '.xlsx': new Set(['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']),
    '.odt': new Set(['application/vnd.oasis.opendocument.text']),
    '.ods': new Set(['application/vnd.oasis.opendocument.spreadsheet']),
    '.odp': new Set(['application/vnd.oasis.opendocument.presentation']),
    '.rtf': new Set(['application/rtf', 'text/rtf']),
    '.epub': new Set(['application/epub+zip']),

    // Plain text / structured text / HTML
    '.txt': new Set(['text/plain']),
    '.csv': new Set(['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain']),
    '.md': new Set(['text/markdown', 'text/x-markdown', 'text/plain']),
    '.html': new Set(['text/html', 'application/xhtml+xml']),
    '.htm': new Set(['text/html', 'application/xhtml+xml']),
    '.json': new Set(['application/json', 'text/json', 'text/plain']),
    '.xml': new Set(['application/xml', 'text/xml']),

    // Audio
    '.mp3': new Set(['audio/mpeg', 'audio/mp3']),
    '.wav': new Set(['audio/wav', 'audio/wave', 'audio/x-wav']),
    '.m4a': new Set(['audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac']),

    // Video
    '.mp4': new Set(['video/mp4']),
    '.mov': new Set(['video/quicktime']),
    '.avi': new Set(['video/x-msvideo', 'video/avi']),

    // Images
    '.png': new Set(['image/png']),
    '.jpg': new Set(['image/jpeg']),
    '.jpeg': new Set(['image/jpeg']),
    '.webp': new Set(['image/webp']),
    '.heic': new Set(['image/heic', 'image/heif']),
};

export const UPLOAD_ACCEPT_ATTR = Object.keys(ALLOWED_UPLOAD_FORMATS).join(',');

export const SUPPORTED_FORMATS_HINT =
    'PDF, DOCX, PPTX, XLSX, ODT, ODS, ODP, RTF, EPUB, TXT, CSV, MD, HTML, JSON, XML, Audio, Video, Images';

export type UploadValidationResult =
    | { valid: true; ext: string; mime: string }
    | { valid: false; status: 400 | 413; error: string };

export function getFileExtension(fileName: string): string {
    const dotIndex = fileName.lastIndexOf('.');
    if (dotIndex < 0) return '';
    return fileName.slice(dotIndex).toLowerCase();
}

export function validateUploadFile(file: {
    name: string;
    size: number;
    type?: string;
}): UploadValidationResult {
    if (file.size > MAX_FILE_BYTES) {
        return {
            valid: false,
            status: 413,
            error: `File is too large. Maximum size is ${MAX_FILE_MB}MB.`,
        };
    }

    const ext = getFileExtension(file.name);
    const allowedMimes = ALLOWED_UPLOAD_FORMATS[ext];
    if (!allowedMimes) {
        return {
            valid: false,
            status: 400,
            error: 'Unsupported file type.',
        };
    }

    const mime = (file.type || '').split(';')[0].trim().toLowerCase();
    if (mime && mime !== 'application/octet-stream' && !allowedMimes.has(mime)) {
        return {
            valid: false,
            status: 400,
            error: 'File type does not match its extension.',
        };
    }

    return { valid: true, ext, mime };
}

export function isDocumentExtension(ext: string): boolean {
    const normalized = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    return (
        (DOCUMENT_OFFICE_EXTENSIONS as readonly string[]).includes(normalized) ||
        (DOCUMENT_TEXT_EXTENSIONS as readonly string[]).includes(normalized)
    );
}
