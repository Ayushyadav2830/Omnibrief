import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    normalizeDocumentText,
    buildDocumentContext,
    detectDocumentType,
    getAdaptiveSummarySpec,
} from '../lib/document-context';

const { mockCreate, mockSaveSummary, mockGetAuthUser, mockCheckRateLimit } = vi.hoisted(() => ({
    mockCreate: vi.fn(),
    mockSaveSummary: vi.fn(),
    mockGetAuthUser: vi.fn(),
    mockCheckRateLimit: vi.fn(),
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
    generateSummary,
    parseValidatedDocumentSummary,
    buildDocumentSummaryPrompt,
    SummaryGenerationError,
} from '../lib/ai';
import { POST as uploadPOST } from '../app/api/upload/route';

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

    it('computes adaptive summary specs across all document length tiers', () => {
        expect(getAdaptiveSummarySpec(150)).toEqual({ summaryWords: '40-80', minKeyPoints: 1, maxKeyPoints: 3 });
        expect(getAdaptiveSummarySpec(800)).toEqual({ summaryWords: '50-100', minKeyPoints: 2, maxKeyPoints: 4 });
        expect(getAdaptiveSummarySpec(5000)).toEqual({ summaryWords: '100-180', minKeyPoints: 4, maxKeyPoints: 7 });
        expect(getAdaptiveSummarySpec(25000)).toEqual({ summaryWords: '180-250', minKeyPoints: 7, maxKeyPoints: 10 });

        const shortPrompt = buildDocumentSummaryPrompt('Short note.', 'document', 'general', getAdaptiveSummarySpec(100));
        expect(shortPrompt).toContain('40-80 word');
        expect(shortPrompt).toContain('1-3 concise bullet points');
        expect(shortPrompt).not.toContain('7-10');
    });
});

describe('Whole-Document Summary Engine (lib/ai.ts)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        delete process.env.GOOGLE_AI_API_KEY;
    });

    it('succeeds on a short document with 1-3 keyPoints and adaptive prompt', async () => {
        const shortText = 'Q1 uptime reached 99.94% across 12 clusters. Failover rolled out on Feb 14, 2026.';
        mockCreate.mockResolvedValueOnce({
            choices: [
                {
                    message: {
                        content: JSON.stringify({
                            summary: 'Q1 uptime reached 99.94% across 12 clusters following the February 14, 2026 failover rollout.',
                            keyPoints: ['99.94% uptime across 12 clusters', 'Failover rolled out Feb 14, 2026'],
                        }),
                    },
                },
            ],
        });

        const result = await generateSummary(shortText, 'document');
        expect(mockCreate).toHaveBeenCalledTimes(1);
        expect(result.keyPoints).toHaveLength(2);
        const sentPrompt = mockCreate.mock.calls[0][0].messages[0].content as string;
        expect(sentPrompt).toContain('40-80 word');
        expect(sentPrompt).toContain('1-3 concise bullet points');
    });

    it('includes unique markers at ~50% and ~95% of a 100k+ char document in the AI prompt', async () => {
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
                                'Regional node uptime remained stable.',
                                'Audit scope covered all production clusters.',
                                'Compliance verification completed on schedule.',
                                'Final board sign-off recorded.',
                            ],
                        }),
                    },
                },
            ],
        });

        const result = await generateSummary(longDoc, 'document');
        expect(result.keyPoints).toHaveLength(7);
        expect(mockCreate).toHaveBeenCalledTimes(1);

        const sentPrompt = mockCreate.mock.calls[0][0].messages[0].content as string;
        expect(sentPrompt).toContain('MID_DOC_MARKER_50_PERCENT');
        expect(sentPrompt).toContain('END_DOC_MARKER_95_PERCENT');
    });

    it('enforces spec.minKeyPoints for long/article documents: retries when below minimum and throws SummaryGenerationError if still below', async () => {
        const longArticle = 'Detailed engineering reliability analysis covering distributed clusters, failover SLAs, and cost metrics. '.repeat(260);
        expect(longArticle.length).toBeGreaterThan(20_000);

        // First attempt returns only 3 keyPoints (below 7 minimum); retry returns 7 -> succeeds
        mockCreate
            .mockResolvedValueOnce({
                choices: [
                    {
                        message: {
                            content: JSON.stringify({
                                summary: 'Long article summary.',
                                keyPoints: ['Point 1', 'Point 2', 'Point 3'],
                            }),
                        },
                    },
                ],
            })
            .mockResolvedValueOnce({
                choices: [
                    {
                        message: {
                            content: JSON.stringify({
                                summary: 'Long article summary.',
                                keyPoints: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'],
                            }),
                        },
                    },
                ],
            });

        const okResult = await generateSummary(longArticle, 'document');
        expect(mockCreate).toHaveBeenCalledTimes(2);
        expect(okResult.keyPoints).toHaveLength(7);
        const retryPrompt = mockCreate.mock.calls[1][0].messages[0].content as string;
        expect(retryPrompt).toContain('at least 7 and at most 10');

        // Repeatedly below minimum -> throws SummaryGenerationError
        vi.clearAllMocks();
        mockCreate
            .mockResolvedValueOnce({
                choices: [{ message: { content: JSON.stringify({ summary: 'S', keyPoints: ['1', '2', '3'] }) } }],
            })
            .mockResolvedValueOnce({
                choices: [{ message: { content: JSON.stringify({ summary: 'S', keyPoints: ['1', '2', '3', '4'] }) } }],
            });

        await expect(generateSummary(longArticle, 'document')).rejects.toThrow(SummaryGenerationError);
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
                            content: '```json\n{"summary":"Recovered valid summary after retry.","keyPoints":["Point 1","Point 2"]}\n```',
                        },
                    },
                ],
            });

        const result = await generateSummary('Short valid report text about Q1 metrics.', 'document');
        expect(mockCreate).toHaveBeenCalledTimes(2);
        expect(result.summary).toBe('Recovered valid summary after retry.');
        expect(result.keyPoints).toEqual(['Point 1', 'Point 2']);
    });

    it('throws SummaryGenerationError on repeated invalid JSON and never leaks raw model text', async () => {
        const rawGarbage = 'RAW_MODEL_LEAK_TEXT_SHOULD_NEVER_APPEAR_IN_RESPONSE {{{';
        mockCreate
            .mockResolvedValueOnce({ choices: [{ message: { content: rawGarbage } }] })
            .mockResolvedValueOnce({ choices: [{ message: { content: rawGarbage } }] });

        await expect(generateSummary('Short valid report text.', 'document')).rejects.toThrow(
            SummaryGenerationError
        );
        expect(mockCreate).toHaveBeenCalledTimes(2);
    });

    it('does not call saveSummary and returns 502 when upload summary generation fails', async () => {
        mockGetAuthUser.mockResolvedValueOnce({ userId: 'user-1', email: 'test@example.com' });
        mockCheckRateLimit.mockResolvedValueOnce({ success: true, limit: 10, remaining: 9, reset: 60 });
        const rawGarbage = 'BROKEN_JSON_OUTPUT';
        mockCreate
            .mockResolvedValueOnce({ choices: [{ message: { content: rawGarbage } }] })
            .mockResolvedValueOnce({ choices: [{ message: { content: rawGarbage } }] });

        const form = new FormData();
        form.append(
            'file',
            new File(['This is a short valid text document for upload failure verification.'], 'note.txt', {
                type: 'text/plain',
            })
        );
        const req = new Request('http://localhost/api/upload', {
            method: 'POST',
            body: form,
        });

        const res = await uploadPOST(req as any);
        const body = await res.json();

        expect(res.status).toBe(502);
        expect(body.success).toBe(false);
        expect(body.error).toBe("We couldn't generate a summary right now. Please try again.");
        expect(mockSaveSummary).not.toHaveBeenCalled();
    });

    it('validates adaptive keyPoints (1-10) and rejects empty/oversized outputs via Zod', () => {
        expect(
            parseValidatedDocumentSummary(
                JSON.stringify({ summary: 'Valid short summary', keyPoints: ['Single key point'] })
            ).keyPoints
        ).toEqual(['Single key point']);

        expect(() =>
            parseValidatedDocumentSummary(JSON.stringify({ summary: 'Only summary, no keyPoints' }))
        ).toThrow();

        expect(() =>
            parseValidatedDocumentSummary(JSON.stringify({ summary: 'Empty keyPoints', keyPoints: [] }))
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
