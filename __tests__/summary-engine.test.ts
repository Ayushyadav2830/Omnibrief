import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    normalizeDocumentText,
    buildDocumentContext,
    detectDocumentType,
} from '../lib/document-context';

const { mockCreate } = vi.hoisted(() => ({
    mockCreate: vi.fn(),
}));

vi.mock('groq-sdk', () => {
    return {
        default: class MockGroq {
            chat = {
                completions: {
                    create: mockCreate,
                },
            };
        },
    };
});

import { generateSummary, parseValidatedDocumentSummary } from '../lib/ai';

describe('Document Context & Type Detection (lib/document-context.ts)', () => {
    it('leaves a clean short document unchanged', () => {
        const shortDoc =
            'Quarterly Operations Update\n\nRevenue grew 14% to $2.4M in Q3 2026.\nCustomer churn dropped from 3.1% to 2.2%.';
        expect(normalizeDocumentText(shortDoc)).toBe(shortDoc);
        expect(buildDocumentContext(shortDoc)).toBe(shortDoc);
    });

    it('strips repeated boilerplate headers/footers and control characters', () => {
        const lines: string[] = [];
        for (let i = 1; i <= 5; i++) {
            lines.push('CONFIDENTIAL INTERNAL MEMO');
            lines.push(`Section ${i} contains important financial data for Q${i}.`);
            lines.push(`Page ${i} of 5`);
        }
        const cleaned = normalizeDocumentText(lines.join('\n') + '\u0000\u0007');
        expect(cleaned).not.toContain('CONFIDENTIAL INTERNAL MEMO');
        expect(cleaned).not.toContain('Page 1 of 5');
        expect(cleaned).toContain('Section 3 contains important financial data for Q3.');
    });

    it('detects contract, report, and transcript document types heuristically', () => {
        const contractText = `MASTER SERVICES AGREEMENT
        This Agreement is entered into as of January 15, 2026, by and between Alpha Corp ("Party") and Beta LLC ("Party"), hereinafter referred to as the Parties.
        WHEREAS, the Parties desire to set forth their mutual obligations, confidentiality, indemnification, termination, and governing law under the jurisdiction of Delaware.`;

        const reportText = `Q4 2026 EXECUTIVE SUMMARY AND ANNUAL REPORT
        Performance Review & Key Findings: Total fiscal year revenue reached $48.2M, representing 22% year-over-year growth across all KPI benchmarks.
        Recommendations: Increase R&D forecast by 8% in Q1 2027.`;

        const transcriptText = `[00:01:12] Speaker 1: Welcome everyone to today's product review.
        [00:02:05] Speaker 2: Thanks for having me. Let's walk through the Q3 metrics.
        [00:03:40] Speaker 1: What were the biggest blockers in onboarding?
        [00:04:15] Speaker 2: Latency on large PDFs was the primary issue.`;

        expect(detectDocumentType(contractText)).toBe('contract');
        expect(detectDocumentType(reportText)).toBe('report');
        expect(detectDocumentType(transcriptText)).toBe('transcript');
        expect(detectDocumentType('Just a brief note about groceries.')).toBe('general');
    });
});

describe('Whole-Document Summary Engine (lib/ai.ts)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        delete process.env.GOOGLE_AI_API_KEY;
    });

    it('includes unique markers at ~50% and ~95% of a 100k+ char document in the AI prompt', async () => {
        // Build a ~120,000-character document with unique markers at ~50% and ~95%
        const fillerSentence = 'This routine operational paragraph describes standard warehouse inventory checks and daily shipping logs. ';
        const sentences: string[] = [];
        for (let i = 0; i < 1200; i++) {
            if (i === 600) {
                sentences.push('CRITICAL MILESTONE 2026: Unique marker MID_DOC_MARKER_50_PERCENT approved $9.5M budget.');
            } else if (i === 1140) {
                sentences.push('FINAL CONCLUSION DEADLINE: Unique marker END_DOC_MARKER_95_PERCENT confirmed for December 31, 2026.');
            } else {
                sentences.push(`${fillerSentence}(Entry #${i}).`);
            }
        }
        const longDoc = sentences.join('\n');
        expect(longDoc.length).toBeGreaterThan(100_000);

        mockCreate.mockResolvedValueOnce({
            choices: [
                {
                    message: {
                        content: JSON.stringify({
                            summary: 'Executive summary covering beginning, middle budget approval, and final conclusion.',
                            keyPoints: [
                                'MID_DOC_MARKER_50_PERCENT approved $9.5M budget.',
                                'END_DOC_MARKER_95_PERCENT confirmed for December 31, 2026.',
                                'Standard warehouse inventory checks documented.',
                            ],
                        }),
                    },
                },
            ],
        });

        const result = await generateSummary(longDoc, 'document');
        expect(result.keyPoints).toHaveLength(3);
        expect(mockCreate).toHaveBeenCalledTimes(1);

        const sentPrompt = mockCreate.mock.calls[0][0].messages[0].content as string;
        expect(sentPrompt).toContain('MID_DOC_MARKER_50_PERCENT');
        expect(sentPrompt).toContain('END_DOC_MARKER_95_PERCENT');
    });

    it('retries once with strict JSON-only instruction on invalid JSON and succeeds', async () => {
        mockCreate
            .mockResolvedValueOnce({
                choices: [{ message: { content: 'Sure! Here is your summary: not valid json at all.' } }],
            })
            .mockResolvedValueOnce({
                choices: [
                    {
                        message: {
                            content: '```json\n{"summary":"Recovered valid summary after retry.","keyPoints":["Point 1","Point 2","Point 3"]}\n```',
                        },
                    },
                ],
            });

        const result = await generateSummary('Short valid report text about Q1 metrics.', 'document');
        expect(mockCreate).toHaveBeenCalledTimes(2);
        expect(result.summary).toBe('Recovered valid summary after retry.');
        expect(result.keyPoints).toEqual(['Point 1', 'Point 2', 'Point 3']);
    });

    it('returns a controlled generic error on repeated invalid JSON and never leaks raw model text', async () => {
        const rawGarbage = 'RAW_MODEL_LEAK_TEXT_SHOULD_NEVER_APPEAR_IN_RESPONSE {{{';
        mockCreate
            .mockResolvedValueOnce({ choices: [{ message: { content: rawGarbage } }] })
            .mockResolvedValueOnce({ choices: [{ message: { content: rawGarbage } }] });

        const result = await generateSummary('Short valid report text.', 'document');
        expect(mockCreate).toHaveBeenCalledTimes(2);
        expect(result.summary).toBe("We couldn't generate a summary right now. Please try again.");
        expect(result.summary).not.toContain('RAW_MODEL_LEAK_TEXT');
        expect(result.keyPoints).toEqual([]);
    });

    it('rejects missing keyPoints and oversized outputs via Zod validation', () => {
        expect(() =>
            parseValidatedDocumentSummary(JSON.stringify({ summary: 'Only summary, no keyPoints' }))
        ).toThrow();

        expect(() =>
            parseValidatedDocumentSummary(
                JSON.stringify({
                    summary: 'Valid summary',
                    keyPoints: ['Only one point'],
                })
            )
        ).toThrow();

        expect(() =>
            parseValidatedDocumentSummary(
                JSON.stringify({
                    summary: 'A'.repeat(6001),
                    keyPoints: ['1', '2', '3'],
                })
            )
        ).toThrow();

        expect(() =>
            parseValidatedDocumentSummary(
                JSON.stringify({
                    summary: 'Valid summary',
                    keyPoints: Array.from({ length: 11 }, (_, i) => `Point ${i + 1}`),
                })
            )
        ).toThrow();
    });
});
