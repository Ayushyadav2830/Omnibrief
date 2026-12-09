import { describe, it, expect, vi, afterAll, beforeAll } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { extractDocument, DocumentExtractionError } from '../lib/document-processor';
import { processFileWithAI } from '../lib/file-processing';
import * as aiModule from '../lib/ai';

function crc32(buf: Buffer): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
}

/** Minimal store-only ZIP builder for tiny OOXML/EPUB test fixtures */
function buildZip(entries: { name: string; content: string | Buffer }[]): Buffer {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const dataBuf = Buffer.isBuffer(entry.content)
            ? entry.content
            : Buffer.from(entry.content, 'utf8');
        const crc = crc32(dataBuf);

        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(0, 8); // store
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(dataBuf.length, 18);
        local.writeUInt32LE(dataBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);

        localParts.push(local, dataBuf);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(dataBuf.length, 20);
        central.writeUInt32LE(dataBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);

        centralParts.push(central);
        offset += local.length + dataBuf.length;
    }

    const centralBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildMinimalPdf(text: string): Buffer {
    const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, '')}) Tj ET`;
    const objects = [
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
        '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
        `4 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj\n`,
        '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
    ];
    let pdf = '%PDF-1.4\n';
    const offsets: number[] = [0];
    for (const obj of objects) {
        offsets.push(Buffer.byteLength(pdf));
        pdf += obj;
    }
    const xrefOffset = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    return Buffer.from(pdf, 'utf8');
}

describe('Document Extraction & Routing (lib/document-processor.ts)', () => {
    let tmpDir = '';

    beforeAll(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'omnibrief-doc-test-'));
    });

    afterAll(async () => {
        if (tmpDir) {
            await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
    });

    it('extracts text from a PDF using officeparser', async () => {
        const pdfPath = path.join(tmpDir, 'sample.pdf');
        await fs.writeFile(pdfPath, buildMinimalPdf('Hello OmniBrief PDF Extraction Test'));
        const res = await extractDocument(pdfPath, 'application/pdf');
        expect(res.metadata.extractor).toBe('officeparser');
        expect(res.text).toContain('Hello OmniBrief PDF Extraction Test');
    });

    it('extracts text from DOCX using officeparser', async () => {
        const docxPath = path.join(tmpDir, 'sample.docx');
        const zip = buildZip([
            {
                name: '[Content_Types].xml',
                content: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
            },
            {
                name: '_rels/.rels',
                content: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
            },
            {
                name: 'word/document.xml',
                content: '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello OmniBrief DOCX Test</w:t></w:r></w:p></w:body></w:document>',
            },
        ]);
        await fs.writeFile(docxPath, zip);
        const res = await extractDocument(
            docxPath,
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        );
        expect(res.metadata.extractor).toBe('officeparser');
        expect(res.text).toContain('Hello OmniBrief DOCX Test');
    });

    it('extracts text from PPTX using officeparser', async () => {
        const pptxPath = path.join(tmpDir, 'sample.pptx');
        const zip = buildZip([
            {
                name: '[Content_Types].xml',
                content: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
            },
            {
                name: 'ppt/presentation.xml',
                content: '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst><p:sldId id="256"/></p:sldIdLst></p:presentation>',
            },
            {
                name: 'ppt/slides/slide1.xml',
                content: '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Hello OmniBrief PPTX Slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
            },
        ]);
        await fs.writeFile(pptxPath, zip);
        const res = await extractDocument(
            pptxPath,
            'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        );
        expect(res.metadata.extractor).toBe('officeparser');
        expect(res.text).toContain('Hello OmniBrief PPTX Slide');
    });

    it('extracts text from XLSX using officeparser', async () => {
        const xlsxPath = path.join(tmpDir, 'sample.xlsx');
        const zip = buildZip([
            {
                name: '[Content_Types].xml',
                content: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
            },
            {
                name: 'xl/sharedStrings.xml',
                content: '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Hello OmniBrief XLSX Cell</t></si></sst>',
            },
            {
                name: 'xl/workbook.xml',
                content: '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>',
            },
            {
                name: 'xl/_rels/workbook.xml.rels',
                content: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
            },
            {
                name: 'xl/worksheets/sheet1.xml',
                content: '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
            },
        ]);
        await fs.writeFile(xlsxPath, zip);
        const res = await extractDocument(
            xlsxPath,
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        expect(res.metadata.extractor).toBe('officeparser');
        expect(res.text).toContain('Hello OmniBrief XLSX Cell');
    });

    it('extracts text from EPUB using officeparser', async () => {
        const epubPath = path.join(tmpDir, 'sample.epub');
        const zip = buildZip([
            { name: 'mimetype', content: 'application/epub+zip' },
            {
                name: 'META-INF/container.xml',
                content: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
            },
            {
                name: 'OEBPS/content.opf',
                content: '<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Sample</dc:title></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>',
            },
            {
                name: 'OEBPS/ch1.xhtml',
                content: '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Hello OmniBrief EPUB Chapter</p></body></html>',
            },
        ]);
        await fs.writeFile(epubPath, zip);
        const res = await extractDocument(epubPath, 'application/epub+zip');
        expect(res.metadata.extractor).toBe('officeparser');
        expect(res.text).toContain('Hello OmniBrief EPUB Chapter');
    });

    it('extracts text from RTF using officeparser', async () => {
        const rtfPath = path.join(tmpDir, 'sample.rtf');
        await fs.writeFile(rtfPath, '{\\rtf1\\ansi Hello OmniBrief RTF Test}');
        const res = await extractDocument(rtfPath, 'application/rtf');
        expect(res.metadata.extractor).toBe('officeparser');
        expect(res.text).toContain('Hello OmniBrief RTF Test');
    });

    it('routes CSV, Markdown, and HTML to text and html-to-text extractors', async () => {
        const csvPath = path.join(tmpDir, 'sample.csv');
        await fs.writeFile(csvPath, 'name,score\nAlice,95\n');
        const csvRes = await extractDocument(csvPath, 'text/csv');
        expect(csvRes.metadata.extractor).toBe('text');
        expect(csvRes.text).toContain('Alice,95');

        const mdPath = path.join(tmpDir, 'sample.md');
        await fs.writeFile(mdPath, '# OmniBrief Heading\n\nMarkdown body text.');
        const mdRes = await extractDocument(mdPath, 'text/markdown');
        expect(mdRes.metadata.extractor).toBe('text');
        expect(mdRes.text).toContain('Markdown body text.');

        const htmlPath = path.join(tmpDir, 'sample.html');
        await fs.writeFile(htmlPath, '<html><body><h1>HTML Title</h1><p>HTML body text.</p></body></html>');
        const htmlRes = await extractDocument(htmlPath, 'text/html');
        expect(htmlRes.metadata.extractor).toBe('html-to-text');
        expect(htmlRes.text).toContain('HTML body text.');
    });

    it('throws safe DocumentExtractionError on corrupt/unsupported files', async () => {
        const corruptDocx = path.join(tmpDir, 'corrupt.docx');
        await fs.writeFile(corruptDocx, 'not-a-valid-zip');
        await expect(extractDocument(corruptDocx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).rejects.toBeInstanceOf(
            DocumentExtractionError
        );

        const unknownFile = path.join(tmpDir, 'unknown.xyz');
        await fs.writeFile(unknownFile, 'data');
        await expect(extractDocument(unknownFile, 'application/octet-stream')).rejects.toBeInstanceOf(
            DocumentExtractionError
        );
    });

    it('routes scanned/empty PDF (< 30 chars) to Gemini PDF vision instead of Tesseract', async () => {
        const emptyPdfPath = path.join(tmpDir, 'scanned.pdf');
        await fs.writeFile(emptyPdfPath, buildMinimalPdf('Hi'));

        const visionSpy = vi
            .spyOn(aiModule, 'generatePDFVisionSummary')
            .mockResolvedValueOnce({
                summary: 'Vision summary result',
                keyPoints: ['Point 1'],
            });

        const result = await processFileWithAI(emptyPdfPath, 'application/pdf', 512, tmpDir);
        expect(visionSpy).toHaveBeenCalledTimes(1);
        expect(result.summary).toBe('Vision summary result');
        visionSpy.mockRestore();
    });

    it('routes a PDF with parameterized MIME and no file extension to vision', async () => {
        const emptyPdfPath = path.join(tmpDir, 'scanned_without_extension');
        await fs.writeFile(emptyPdfPath, buildMinimalPdf('Hi'));

        const visionSpy = vi
            .spyOn(aiModule, 'generatePDFVisionSummary')
            .mockResolvedValueOnce({
                summary: 'Vision summary without extension',
                keyPoints: ['Point 1'],
            });

        const result = await processFileWithAI(
            emptyPdfPath,
            'application/pdf; charset=binary',
            512,
            tmpDir
        );
        expect(visionSpy).toHaveBeenCalledTimes(1);
        expect(result.summary).toBe('Vision summary without extension');
        visionSpy.mockRestore();
    });
});

