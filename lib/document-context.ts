export type DocumentType =
    | 'contract'
    | 'invoice'
    | 'research-paper'
    | 'report'
    | 'meeting-notes'
    | 'article'
    | 'transcript'
    | 'certificate'
    | 'general';

export interface AdaptiveSummarySpec {
    summaryWords: string;
    minKeyPoints: number;
    maxKeyPoints: number;
}

export function getAdaptiveSummarySpec(charLength: number): AdaptiveSummarySpec {
    if (charLength < 300) {
        return { summaryWords: '40-80', minKeyPoints: 1, maxKeyPoints: 3 };
    }
    if (charLength < 1500) {
        return { summaryWords: '50-100', minKeyPoints: 2, maxKeyPoints: 4 };
    }
    if (charLength <= 20000) {
        return { summaryWords: '100-180', minKeyPoints: 4, maxKeyPoints: 7 };
    }
    return { summaryWords: '180-250', minKeyPoints: 7, maxKeyPoints: 10 };
}

const DEFAULT_MAX_CHARS = 90_000;

const STOPWORDS = new Set([
    'about', 'above', 'after', 'again', 'against', 'almost', 'alone', 'along',
    'already', 'also', 'although', 'always', 'among', 'another', 'around',
    'because', 'become', 'before', 'being', 'below', 'between', 'both', 'could',
    'during', 'each', 'either', 'enough', 'even', 'every', 'first', 'following',
    'found', 'from', 'further', 'have', 'having', 'here', 'herself', 'himself',
    'however', 'into', 'itself', 'just', 'large', 'later', 'least', 'less',
    'like', 'likely', 'made', 'make', 'many', 'might', 'more', 'most', 'much',
    'must', 'neither', 'never', 'next', 'none', 'nothing', 'often', 'only',
    'other', 'others', 'otherwise', 'ought', 'ourselves', 'over', 'perhaps',
    'quite', 'rather', 'really', 'same', 'several', 'shall', 'should', 'since',
    'some', 'something', 'sometimes', 'still', 'such', 'than', 'that', 'their',
    'theirs', 'them', 'themselves', 'then', 'there', 'therefore', 'these',
    'they', 'this', 'those', 'though', 'through', 'throughout', 'thus', 'together',
    'toward', 'towards', 'under', 'until', 'upon', 'very', 'well', 'were',
    'what', 'whatever', 'when', 'where', 'whereas', 'whether', 'which', 'while',
    'whom', 'whose', 'will', 'with', 'within', 'without', 'would', 'your',
    'yours', 'yourself',
]);

const ACTION_OR_SIGNAL_WORDS = /\b(agree|agreed|agreement|action|approve|approved|amount|conclusion|confirm|confirmed|cost|deadline|decide|decided|decision|deliverable|due|effective|fee|finding|findings|grant|important|liability|milestone|must|next steps|notice|obligation|payment|penalty|recommend|recommendation|require|required|result|results|risk|risks|shall|sign|signed|summary|target|terminate|termination|total|warn|warning)\b/i;

const PAGE_NUMBER_LINE = /^(?:page\s+\d+(?:\s*(?:of|\/)\s*\d+)?|\d+\s*(?:of|\/)\s*\d+|-\s*\d+\s*-)$/i;

/**
 * Cleans control characters and excess whitespace while preserving paragraphs,
 * headings, and list structures, and safely removes repeated boilerplate headers/footers.
 */
export function normalizeDocumentText(text: string): string {
    if (!text) return '';

    // Strip ASCII control chars except \t (0x09) and \n (0x0A) after normalizing CR/CRLF
    const unified = text
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

    const rawLines = unified.split('\n').map((line) =>
        line.replace(/[ \t]+$/g, '').replace(/[ \t]{2,}/g, ' ')
    );

    // Count candidate short boilerplate lines (not list items, not empty)
    const lineCounts = new Map<string, number>();
    for (const line of rawLines) {
        const trimmed = line.trim();
        if (
            trimmed.length >= 4 &&
            trimmed.length <= 120 &&
            !/^([-*•+]|\d+[.)])\s+/.test(trimmed)
        ) {
            const key = trimmed.toLowerCase();
            lineCounts.set(key, (lineCounts.get(key) ?? 0) + 1);
        }
    }

    const repeatedBoilerplate = new Set<string>();
    for (const [key, count] of lineCounts.entries()) {
        if (count >= 3) {
            repeatedBoilerplate.add(key);
        }
    }

    const cleanedLines: string[] = [];
    let blankRun = 0;

    for (const line of rawLines) {
        const trimmed = line.trim();
        if (!trimmed) {
            blankRun += 1;
            if (blankRun <= 1 && cleanedLines.length > 0) {
                cleanedLines.push('');
            }
            continue;
        }

        if (PAGE_NUMBER_LINE.test(trimmed)) {
            continue;
        }

        if (repeatedBoilerplate.has(trimmed.toLowerCase())) {
            continue;
        }

        blankRun = 0;
        cleanedLines.push(line.replace(/^\s+/, (ws) => (ws.length >= 2 ? '  ' : ws)));
    }

    while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] === '') {
        cleanedLines.pop();
    }

    return cleanedLines.join('\n');
}

interface CandidateSentence {
    index: number;
    text: string;
    isHeading: boolean;
    zone: 'beginning' | 'middle' | 'end';
    score: number;
}

function isHeadingLine(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed || trimmed.length > 100) return false;
    if (/^#{1,6}\s+/.test(trimmed)) return true;
    if (/^[A-Z0-9][A-Z0-9\s\-:&/]{3,80}$/.test(trimmed) && /[A-Z]{2,}/.test(trimmed)) return true;
    if (/^\d+(?:\.\d+)*\.?\s+[A-Z]/.test(trimmed) && !/[.!?]$/.test(trimmed)) return true;
    return false;
}

function splitIntoSentences(normalized: string): { text: string; isHeading: boolean }[] {
    const blocks = normalized.split(/\n{2,}/);
    const items: { text: string; isHeading: boolean }[] = [];

    for (const block of blocks) {
        const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
        for (const line of lines) {
            if (isHeadingLine(line) || /^([-*•+]|\d+[.)])\s+/.test(line)) {
                items.push({ text: line, isHeading: isHeadingLine(line) });
                continue;
            }
            const parts = line
                .split(/(?<=[.!?])\s+(?=[A-Z0-9"“(\[])/)
                .map((s) => s.trim())
                .filter(Boolean);
            for (const part of parts) {
                items.push({ text: part, isHeading: false });
            }
        }
    }

    return items;
}

function computeWordFrequencies(sentences: { text: string }[]): Map<string, number> {
    const freq = new Map<string, number>();
    for (const s of sentences) {
        const words = s.text.toLowerCase().match(/[a-z]{4,}/g) ?? [];
        for (const w of words) {
            if (!STOPWORDS.has(w)) {
                freq.set(w, (freq.get(w) ?? 0) + 1);
            }
        }
    }
    return freq;
}

function scoreSentence(
    item: { text: string; isHeading: boolean },
    index: number,
    total: number,
    afterHeading: boolean,
    wordFreq: Map<string, number>
): number {
    let score = 0;
    const text = item.text;
    const ratio = total <= 1 ? 0 : index / (total - 1);

    // Headings and lead sentences right after headings
    if (item.isHeading) score += 6;
    if (afterHeading) score += 3;

    // Position boost for opening and closing sections
    if (ratio <= 0.12) score += 4;
    else if (ratio >= 0.88) score += 4;
    else if (ratio >= 0.4 && ratio <= 0.6) score += 1.5;

    // Numbers, currency, percentages, dates
    const numberMatches = text.match(/\b\d+(?:[.,:/-]\d+)*%?\b/g);
    if (numberMatches) {
        score += Math.min(4, numberMatches.length * 1.5);
    }
    if (/\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|q[1-4]|20\d{2}|19\d{2})\b/i.test(text)) {
        score += 2.5;
    }

    // Proper nouns / names / acronyms (beyond the first word)
    const properNouns = text.slice(1).match(/\b[A-Z][a-zA-Z]{2,}\b/g);
    if (properNouns) {
        score += Math.min(3, properNouns.length * 0.8);
    }

    // Action / decision / risk vocabulary
    const actionMatches = text.match(new RegExp(ACTION_OR_SIGNAL_WORDS.source, 'gi'));
    if (actionMatches) {
        score += Math.min(4, actionMatches.length * 1.5);
    }

    // Repeated key terms across the document
    const words = text.toLowerCase().match(/[a-z]{4,}/g) ?? [];
    let termScore = 0;
    const seenInSentence = new Set<string>();
    for (const w of words) {
        if (STOPWORDS.has(w) || seenInSentence.has(w)) continue;
        seenInSentence.add(w);
        const f = wordFreq.get(w) ?? 0;
        if (f >= 3) termScore += Math.min(1.5, Math.log2(f) * 0.4);
    }
    score += Math.min(4, termScore);

    // Penalize ultra-short non-heading fragments
    if (!item.isHeading && text.length < 25) {
        score -= 1.5;
    }

    return score;
}

/**
 * Returns the full normalized text when it fits within `maxChars`.
 * Otherwise performs deterministic extractive compression (no extra AI calls)
 * preserving beginning, middle, and end coverage in original document order.
 */
export function buildDocumentContext(text: string, maxChars: number = DEFAULT_MAX_CHARS): string {
    const normalized = normalizeDocumentText(text);
    if (normalized.length <= maxChars) {
        return normalized;
    }

    const rawItems = splitIntoSentences(normalized);
    if (rawItems.length === 0) {
        return normalized.slice(0, maxChars);
    }

    const wordFreq = computeWordFrequencies(rawItems);
    const seen = new Set<string>();
    const candidates: CandidateSentence[] = [];

    for (let i = 0; i < rawItems.length; i++) {
        const item = rawItems[i];
        const dedupeKey = item.text.toLowerCase().replace(/\s+/g, ' ').trim();
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const ratio = rawItems.length <= 1 ? 0 : i / (rawItems.length - 1);
        const zone: CandidateSentence['zone'] =
            ratio < 0.34 ? 'beginning' : ratio < 0.67 ? 'middle' : 'end';
        const afterHeading = i > 0 && rawItems[i - 1].isHeading;

        candidates.push({
            index: i,
            text: item.text,
            isHeading: item.isHeading,
            zone,
            score: scoreSentence(item, i, rawItems.length, afterHeading, wordFreq),
        });
    }

    // Reserve character budgets across beginning (35%), middle (35%), and end (30%)
    const zoneBudgets: Record<CandidateSentence['zone'], number> = {
        beginning: Math.floor(maxChars * 0.35),
        middle: Math.floor(maxChars * 0.35),
        end: Math.floor(maxChars * 0.30),
    };

    const selectedIndices = new Set<number>();
    let usedChars = 0;

    for (const zone of ['beginning', 'middle', 'end'] as const) {
        const zonePool = candidates
            .filter((c) => c.zone === zone)
            .sort((a, b) => b.score - a.score || a.index - b.index);

        let zoneUsed = 0;
        const budget = zoneBudgets[zone];

        for (const c of zonePool) {
            const cost = c.text.length + 1;
            if (zoneUsed + cost <= budget && usedChars + cost <= maxChars) {
                selectedIndices.add(c.index);
                zoneUsed += cost;
                usedChars += cost;
            }
        }
    }

    // Fill any leftover budget with the highest-scoring remaining sentences
    const remainingPool = candidates
        .filter((c) => !selectedIndices.has(c.index))
        .sort((a, b) => b.score - a.score || a.index - b.index);

    for (const c of remainingPool) {
        const cost = c.text.length + 1;
        if (usedChars + cost <= maxChars) {
            selectedIndices.add(c.index);
            usedChars += cost;
        }
    }

    const ordered = candidates
        .filter((c) => selectedIndices.has(c.index))
        .sort((a, b) => a.index - b.index)
        .map((c) => c.text);

    const joined = ordered.join('\n');
    return joined.length <= maxChars ? joined : joined.slice(0, maxChars);
}

const TYPE_PATTERNS: Record<Exclude<DocumentType, 'general'>, RegExp[]> = {
    contract: [
        /\b(agreement|hereinafter|whereas|indemnify|indemnification|governing law|jurisdiction|confidentiality|witnesseth|party of the first part|effective date|termination|covenant|warranty|arbitration)\b/gi,
        /\b(party|parties|obligations|counterparts|severability|force majeure|binding)\b/gi,
    ],
    invoice: [
        /\b(invoice|bill to|ship to|subtotal|total due|amount due|balance due|purchase order|po number|unit price|remit to|payment terms)\b/gi,
        /\b(qty|quantity|tax|invoice #|invoice no|due date)\b/gi,
    ],
    'research-paper': [
        /\b(abstract|methodology|hypothesis|et al\.|references|bibliography|literature review|experiment|dataset|statistical|p\s*[<≤]\s*0\.\d+)\b/gi,
        /\b(introduction|methods|results|discussion|conclusion|citation|peer-reviewed)\b/gi,
    ],
    report: [
        /\b(executive summary|key findings|recommendations|annual report|quarterly report|fiscal year|kpi|metrics|performance review|quarter|q[1-4]\s+20\d{2})\b/gi,
        /\b(overview|findings|forecast|revenue|growth|year-over-year|yoy|benchmark)\b/gi,
    ],
    'meeting-notes': [
        /\b(attendees|participants|agenda|action items|meeting minutes|minutes of meeting|next steps|follow-up|decisions made|meeting notes)\b/gi,
        /\b(owner|assigned to|due by|discussed|agreed to)\b/gi,
    ],
    transcript: [
        /(?:^|\n)\s*(?:\[\d{1,2}:\d{2}(?::\d{2})?\]|\d{1,2}:\d{2}(?::\d{2})?)\s+/gm,
        /(?:^|\n)\s*(?:Speaker\s+\d+|Interviewer|Interviewee|Host|Guest|[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s*:/gm,
    ],
    certificate: [
        /\b(certificate of|this certifies that|hereby certifies|awarded to|in recognition of|successfully completed|credential id|authorized signature)\b/gi,
        /\b(issued on|valid until|completion|accredited|conferred)\b/gi,
    ],
    article: [
        /\b(byline|published on|read time|editorial|opinion|staff writer|correspondent|subscribe)\b/gi,
    ],
};

/**
 * Heuristically detects the document type to tailor the summarization prompt.
 * Never makes external/AI calls and is not exposed in API/DB responses.
 */
export function detectDocumentType(text: string): DocumentType {
    if (!text || text.trim().length === 0) {
        return 'general';
    }

    const sample = text.slice(0, 30_000);
    let bestType: DocumentType = 'general';
    let bestScore = 0;

    for (const [docType, patterns] of Object.entries(TYPE_PATTERNS) as [
        Exclude<DocumentType, 'general'>,
        RegExp[],
    ][]) {
        let score = 0;
        for (let i = 0; i < patterns.length; i++) {
            const matches = sample.match(patterns[i]);
            if (matches) {
                // First pattern carries higher specificity weight
                const weight = i === 0 ? 2 : 1;
                score += Math.min(12, matches.length) * weight;
            }
        }

        if (score > bestScore) {
            bestScore = score;
            bestType = docType;
        }
    }

    // Require a minimum signal threshold so generic prose isn't misclassified
    return bestScore >= 4 ? bestType : 'general';
}
