export const PROCESSING_BUDGET_MS = 50_000;

export class ProcessingTimeoutError extends Error {
    constructor(message = 'Processing budget exceeded') {
        super(message);
        this.name = 'ProcessingTimeoutError';
    }
}

export function createProcessingBudget(budgetMs = PROCESSING_BUDGET_MS): {
    signal: AbortSignal;
    clear: () => void;
} {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        controller.abort(new ProcessingTimeoutError());
    }, budgetMs);

    return {
        signal: controller.signal,
        clear: () => clearTimeout(timer),
    };
}

export function isProcessingAbort(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    if (error instanceof ProcessingTimeoutError) return true;
    if (error instanceof Error) {
        if (error.name === 'AbortError' || error.name === 'ProcessingTimeoutError') {
            return true;
        }
    }
    return false;
}

export function combineAbortSignals(a: AbortSignal, b?: AbortSignal): AbortSignal {
    if (!b) return a;
    const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
    if (typeof anyFn === 'function') {
        return anyFn([a, b]);
    }

    const controller = new AbortController();
    const onAbort = (src: AbortSignal) => {
        if (!controller.signal.aborted) {
            controller.abort(src.reason);
        }
    };

    if (a.aborted) {
        controller.abort(a.reason);
        return controller.signal;
    }
    if (b.aborted) {
        controller.abort(b.reason);
        return controller.signal;
    }

    a.addEventListener('abort', () => onAbort(a), { once: true });
    b.addEventListener('abort', () => onAbort(b), { once: true });
    return controller.signal;
}
