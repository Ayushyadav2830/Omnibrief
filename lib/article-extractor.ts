import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { convert as htmlToText } from 'html-to-text';

export const MAX_HTML_BYTES = 5 * 1024 * 1024; // 5MB cap for HTML pages
const MIN_READABILITY_CHARS = 300;
const MIN_READABLE_CHARS = 120;

const BLOCKED_SHELL_PATTERN =
    /(?:please enable javascript|javascript is required|you need to enable javascript|enable cookies and javascript|sign in to continue|log in to continue|subscribe to continue reading|create a free account to read|access denied|checking your browser)/i;

const CHROME_SELECTORS = [
    'nav',
    'header',
    'footer',
    'aside',
    'script',
    'style',
    'noscript',
    'form',
    'iframe',
    'svg',
    '[role="navigation"]',
    '[role="banner"]',
    '[role="contentinfo"]',
    '[aria-label*="cookie" i]',
    '[class*="cookie" i]',
    '[id*="cookie" i]',
    '[class*="consent" i]',
    '[id*="consent" i]',
    '[class*="advert" i]',
    '[id*="advert" i]',
    '[class*="ad-banner" i]',
    '[class*="ad-slot" i]',
    '[id*="ad-slot" i]',
    '[class*="newsletter" i]',
].join(', ');

export class ArticleExtractionError extends Error {
    constructor(
        message = "We couldn't extract readable article text from that link. It may require JavaScript, a login, or a subscription."
    ) {
        super(message);
        this.name = 'ArticleExtractionError';
    }
}

export interface ExtractedArticle {
    title?: string;
    byline?: string;
    textContent: string;
    method: 'readability' | 'html-to-text';
}

export function isHtmlContentType(contentType: string | null | undefined): boolean {
    if (!contentType) return false;
    const normalized = contentType.split(';')[0].trim().toLowerCase();
    return normalized === 'text/html' || normalized === 'application/xhtml+xml';
}

function cleanExtractedText(raw: string): string {
    return raw
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function extractArticleFromHtml(html: string, url: string): ExtractedArticle {
    if (!html || !html.trim()) {
        throw new ArticleExtractionError();
    }

    // 1. Try Mozilla Readability on a linkedom DOM
    try {
        const { document } = parseHTML(html);
        // Set base URL if possible for relative link resolution inside Readability
        if (url) {
            try {
                const base = document.createElement('base');
                base.setAttribute('href', url);
                document.head?.appendChild(base);
            } catch {
                // Ignore if document has no head
            }
        }
        const reader = new Readability(document as unknown as Document);
        const article = reader.parse();
        const readabilityText = cleanExtractedText(article?.textContent || '');

        if (readabilityText.length >= MIN_READABILITY_CHARS && !BLOCKED_SHELL_PATTERN.test(readabilityText.slice(0, 400))) {
            return {
                title: article?.title?.trim() || undefined,
                byline: article?.byline?.trim() || undefined,
                textContent: readabilityText,
                method: 'readability',
            };
        }
    } catch {
        // Fall through to html-to-text fallback
    }

    // 2. Fallback: strip navigation/chrome/ads/cookie banners on a fresh DOM and run html-to-text
    const { document: fallbackDoc } = parseHTML(html);
    const pageTitle = fallbackDoc.querySelector('title')?.textContent?.trim() || undefined;

    for (const el of fallbackDoc.querySelectorAll(CHROME_SELECTORS)) {
        el.remove();
    }

    const bodyHtml = fallbackDoc.body?.innerHTML || fallbackDoc.documentElement?.innerHTML || '';
    const fallbackText = cleanExtractedText(
        htmlToText(bodyHtml, {
            wordwrap: false,
            selectors: [
                { selector: 'a', options: { ignoreHref: true } },
                { selector: 'img', format: 'skip' },
            ],
        })
    );

    if (
        fallbackText.length < MIN_READABLE_CHARS ||
        (fallbackText.length < 400 && BLOCKED_SHELL_PATTERN.test(fallbackText))
    ) {
        throw new ArticleExtractionError();
    }

    return {
        title: pageTitle,
        textContent: fallbackText,
        method: 'html-to-text',
    };
}
