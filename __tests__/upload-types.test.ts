import { describe, it, expect } from 'vitest';
import {
    MAX_FILE_BYTES,
    ALLOWED_UPLOAD_FORMATS,
    validateUploadFile,
} from '../lib/upload-types';

describe('Shared Upload Contract (lib/upload-types.ts)', () => {
    it('accepts every extension in ALLOWED_UPLOAD_FORMATS with its matching MIME type', () => {
        const expectedNewExts = [
            '.pptx',
            '.xlsx',
            '.odt',
            '.ods',
            '.odp',
            '.rtf',
            '.epub',
            '.csv',
            '.md',
            '.html',
            '.htm',
            '.json',
            '.xml',
        ];
        for (const ext of expectedNewExts) {
            expect(ALLOWED_UPLOAD_FORMATS[ext]).toBeDefined();
        }

        for (const [ext, mimes] of Object.entries(ALLOWED_UPLOAD_FORMATS)) {
            const firstMime = Array.from(mimes)[0];
            const res = validateUploadFile({
                name: `sample${ext}`,
                size: 1024,
                type: firstMime,
            });
            expect(res).toEqual({ valid: true, ext, mime: firstMime });
        }
    });

    it('rejects executable and unknown extensions', () => {
        for (const name of ['malware.exe', 'script.sh', 'run.bat', 'unknown.xyz', 'noext']) {
            const res = validateUploadFile({
                name,
                size: 512,
                type: 'application/octet-stream',
            });
            expect(res.valid).toBe(false);
            if (!res.valid) {
                expect(res.status).toBe(400);
            }
        }
    });

    it('rejects MIME/extension mismatches and arbitrary text/* MIMEs', () => {
        const mismatched = [
            { name: 'report.pdf', type: 'text/plain' },
            { name: 'notes.txt', type: 'text/javascript' },
            { name: 'notes.txt', type: 'application/pdf' },
            { name: 'photo.png', type: 'text/html' },
            { name: 'deck.pptx', type: 'application/json' },
        ];

        for (const file of mismatched) {
            const res = validateUploadFile({ ...file, size: 1024 });
            expect(res.valid).toBe(false);
            if (!res.valid) {
                expect(res.status).toBe(400);
            }
        }
    });

    it('allows empty or application/octet-stream MIME only when extension is allowed', () => {
        expect(
            validateUploadFile({ name: 'book.epub', size: 1024, type: '' }).valid
        ).toBe(true);
        expect(
            validateUploadFile({ name: 'book.epub', size: 1024, type: 'application/octet-stream' }).valid
        ).toBe(true);
        expect(
            validateUploadFile({ name: 'payload.exe', size: 1024, type: '' }).valid
        ).toBe(false);
    });

    it('accepts exactly 4MB and rejects 4MB + 1 byte with 413', () => {
        const atLimit = validateUploadFile({
            name: 'exact.txt',
            size: MAX_FILE_BYTES,
            type: 'text/plain',
        });
        expect(atLimit.valid).toBe(true);

        const overLimit = validateUploadFile({
            name: 'over.txt',
            size: MAX_FILE_BYTES + 1,
            type: 'text/plain',
        });
        expect(overLimit.valid).toBe(false);
        if (!overLimit.valid) {
            expect(overLimit.status).toBe(413);
        }
    });
});
