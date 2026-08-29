import { Actor, log } from 'apify';

interface ProxyConfig {
    host: string;
    port: number;
    username?: string;
    password?: string;
}

interface Input {
    emails?: string[] | string;
    backendUrl?: string;
    proxy?: ProxyConfig;
    concurrency?: number;
    retryCount?: number;
    timeout?: number;
}

interface CheckIfEmailExistsResult {
    input: string;
    is_reachable: 'safe' | 'risky' | 'invalid' | 'unknown' | string;
    misc?: {
        is_disposable?: boolean;
        is_role_account?: boolean;
        is_b2c?: boolean;
        gravatar_url?: string | null;
        haveibeenpwned?: unknown;
        [key: string]: unknown;
    };
    mx?: {
        accepts_mail?: boolean;
        records?: string[];
        [key: string]: unknown;
    };
    smtp?: {
        can_connect_smtp?: boolean;
        has_full_inbox?: boolean;
        is_catch_all?: boolean;
        is_deliverable?: boolean;
        is_disabled?: boolean;
        verif_method?: Record<string, unknown>;
        [key: string]: unknown;
    };
    syntax?: {
        address?: string;
        domain?: string;
        is_valid_syntax?: boolean;
        username?: string;
        normalized_email?: string;
        suggestion?: string | null;
        [key: string]: unknown;
    };
    debug?: {
        backend_name?: string;
        duration?: { secs?: number; nanos?: number };
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

interface EmailResult {
    email: string;
    is_valid: boolean;
    result?: CheckIfEmailExistsResult;
    error?: string;
    attempts: number;
}

/**
 * Batched dataset writer with auto-flush mechanism to reduce I/O overhead.
 */
class DatasetBatchWriter {
    private buffer: Record<string, unknown>[] = [];
    private readonly batchSize: number;
    private readonly flushIntervalMs: number;
    private timer: ReturnType<typeof setInterval> | null = null;
    private isFlushing = false;

    constructor(batchSize = 50, flushIntervalMs = 1500) {
        this.batchSize = batchSize;
        this.flushIntervalMs = flushIntervalMs;
        this.startTimer();
    }

    private startTimer(): void {
        this.timer = setInterval(() => {
            void this.flush();
        }, this.flushIntervalMs);
    }

    async push(item: Record<string, unknown>): Promise<void> {
        this.buffer.push(item);
        if (this.buffer.length >= this.batchSize) {
            await this.flush();
        }
    }

    async flush(): Promise<void> {
        if (this.buffer.length === 0 || this.isFlushing) return;
        this.isFlushing = true;
        const toFlush = this.buffer.splice(0, this.buffer.length);
        try {
            await Actor.pushData(toFlush);
        } catch (err) {
            log.error(`Failed to push data batch to dataset: ${err instanceof Error ? err.message : String(err)}`);
            // Put items back in buffer to avoid losing data
            this.buffer.unshift(...toFlush);
        } finally {
            this.isFlushing = false;
        }
    }

    async close(): Promise<void> {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        await this.flush();
    }
}

/**
 * Check if backend is reachable and healthy before starting verification batch.
 */
async function checkBackendHealth(backendUrl: string, maxRetries = 15): Promise<boolean> {
    const healthUrl = new URL('/health', backendUrl).toString();

    for (let i = 0; i < maxRetries; i++) {
        try {
            const response = await fetch(healthUrl, {
                signal: AbortSignal.timeout(2500),
            });

            if (response.ok) {
                log.info(`Backend is healthy at ${backendUrl}`);
                return true;
            }
        } catch {
            log.debug(`Health check attempt ${i + 1}/${maxRetries} failed for ${healthUrl}`);
        }

        if (i < maxRetries - 1) {
            await new Promise<void>((resolve) => {
                setTimeout(resolve, 1000);
            });
        }
    }

    return false;
}

/**
 * Verify a single email with smart retries and timeout.
 */
async function verifyEmail(
    email: string,
    backendCheckUrl: string,
    proxy: ProxyConfig | undefined,
    retryCount: number,
    timeoutSeconds: number,
): Promise<EmailResult> {
    let lastError: Error | null = null;
    const bodyPayload = JSON.stringify({
        to_email: email,
        ...(proxy ? { proxy } : {}),
    });

    for (let attempt = 0; attempt <= retryCount; attempt++) {
        try {
            const response = await fetch(backendCheckUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: bodyPayload,
                signal: AbortSignal.timeout(timeoutSeconds * 1000),
            });

            if (!response.ok) {
                const text = await response.text().catch(() => '');
                const isClientError = response.status >= 400 && response.status < 500 && response.status !== 429;
                const err = new Error(
                    `Backend responded with status ${response.status} ${response.statusText}${text ? `: ${text}` : ''}`,
                );

                // Fail fast on non-retryable 4xx client errors
                if (isClientError) {
                    return {
                        email,
                        is_valid: false,
                        error: err.message,
                        attempts: attempt + 1,
                    };
                }

                throw err;
            }

            const result = (await response.json()) as CheckIfEmailExistsResult;
            const isSafe = result.is_reachable === 'safe';
            const isRiskyDeliverable =
                result.is_reachable === 'risky' &&
                result.syntax?.is_valid_syntax !== false &&
                result.smtp?.is_deliverable === true;

            return {
                email,
                is_valid: isSafe || isRiskyDeliverable,
                result,
                attempts: attempt + 1,
            };
        } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error));

            if (attempt < retryCount) {
                const backoffMs = Math.min(1000 * 2 ** attempt + Math.random() * 200, 5000);
                log.warning(
                    `Attempt ${attempt + 1}/${retryCount + 1} failed for "${email}" (${lastError.message}), retrying in ${Math.round(backoffMs)}ms...`,
                );
                await new Promise<void>((resolve) => {
                    setTimeout(resolve, backoffMs);
                });
            }
        }
    }

    return {
        email,
        is_valid: false,
        error: lastError?.message || 'Verification failed after maximum retries',
        attempts: retryCount + 1,
    };
}

/**
 * Worker pool concurrency runner.
 */
async function runWorkerPool<T, R>(
    items: T[],
    concurrency: number,
    workerFn: (item: T, index: number) => Promise<R>,
    onProgress?: (completed: number, total: number) => void,
): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let nextIndex = 0;
    let completedCount = 0;

    const worker = async (): Promise<void> => {
        while (true) {
            const index = nextIndex++;
            if (index >= items.length) break;
            const item = items[index];
            const result = await workerFn(item, index);
            results[index] = result;
            completedCount++;
            if (onProgress) {
                onProgress(completedCount, items.length);
            }
        }
    };

    const workerCount = Math.min(concurrency, items.length);
    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i++) {
        workers.push(worker());
    }
    await Promise.all(workers);
    return results;
}

/**
 * Parse and normalize emails from string or string array.
 */
function parseEmailList(inputEmails: unknown): string[] {
    if (!inputEmails) return [];

    const rawList: string[] = [];

    if (typeof inputEmails === 'string') {
        rawList.push(...inputEmails.split(/[\r\n,; \t]+/));
    } else if (Array.isArray(inputEmails)) {
        for (const item of inputEmails) {
            if (typeof item === 'string') {
                rawList.push(...item.split(/[\r\n,; \t]+/));
            }
        }
    }

    return rawList.map((email) => email.trim()).filter((email) => email.length > 0);
}

await Actor.main(async () => {
    const input = await Actor.getInput<Input>();

    if (!input) {
        log.warning('Input is missing. Provide at least an "emails" list. Exiting gracefully.');
        await Actor.setStatusMessage('No input provided.');
        return;
    }

    const {
        emails,
        backendUrl = process.env.BACKEND_URL || 'http://localhost:8080',
        proxy,
        concurrency = 10,
        retryCount = 2,
        timeout = 30,
    } = input;

    // Parse and clean emails
    const cleanEmails = parseEmailList(emails);

    if (cleanEmails.length === 0) {
        log.warning('No valid emails found in input. Exiting gracefully.');
        await Actor.setStatusMessage('No valid emails found to process.');
        return;
    }

    // Validate parameters
    const safeConcurrency = Math.max(1, Math.min(50, Number(concurrency) || 10));
    const safeRetryCount = Math.max(0, Math.min(5, Number(retryCount) ?? 2));
    const safeTimeout = Math.max(5, Math.min(300, Number(timeout) || 30));

    log.info(`Starting email verification actor`);
    log.info(`Total input emails: ${cleanEmails.length}`);
    log.info(`Backend URL: "${backendUrl}"`);
    log.info(`Config: concurrency=${safeConcurrency}, retryCount=${safeRetryCount}, timeout=${safeTimeout}s`);

    // Check backend health
    const isHealthy = await checkBackendHealth(backendUrl);
    if (!isHealthy) {
        throw new Error(
            `Backend at "${backendUrl}" is not responding. Please ensure the backend server is running and accessible.`,
        );
    }

    // Deduplicate unique emails for verification while preserving original output mapping
    const uniqueEmailMap = new Map<string, string>();
    for (const email of cleanEmails) {
        const normalized = email.toLowerCase();
        if (!uniqueEmailMap.has(normalized)) {
            uniqueEmailMap.set(normalized, email);
        }
    }
    const uniqueEmails = Array.from(uniqueEmailMap.values());
    const duplicatesCount = cleanEmails.length - uniqueEmails.length;
    if (duplicatesCount > 0) {
        log.info(
            `Optimizing run: ${duplicatesCount} duplicate email(s) detected. Verifying ${uniqueEmails.length} unique email(s).`,
        );
    }

    const backendCheckUrl = new URL('/v0/check_email', backendUrl).toString();
    const batchWriter = new DatasetBatchWriter(50, 1000);
    const verificationCache = new Map<string, EmailResult>();

    let safeCount = 0;
    let riskyCount = 0;
    let invalidCount = 0;
    let unknownCount = 0;
    let failedCount = 0;

    let lastStatusUpdate = 0;
    const updateProgressStatus = async (completed: number, total: number) => {
        const now = Date.now();
        if (now - lastStatusUpdate > 1000 || completed === total) {
            lastStatusUpdate = now;
            const percent = Math.round((completed / total) * 100);
            await Actor.setStatusMessage(
                `Progress: ${completed}/${total} (${percent}%) | Safe: ${safeCount}, Risky: ${riskyCount}, Invalid: ${invalidCount}, Unknown: ${unknownCount}, Failed: ${failedCount}`,
            );
        }
    };

    // Verify all unique emails with high-performance worker pool
    await runWorkerPool(
        uniqueEmails,
        safeConcurrency,
        async (email) => {
            const result = await verifyEmail(email, backendCheckUrl, proxy, safeRetryCount, safeTimeout);
            verificationCache.set(email.toLowerCase(), result);

            const reachability = result.result?.is_reachable;
            if (result.error) {
                failedCount++;
                log.error(`Failed to verify "${email}": ${result.error}`);
            } else {
                if (reachability === 'safe') safeCount++;
                else if (reachability === 'risky') riskyCount++;
                else if (reachability === 'invalid') invalidCount++;
                else unknownCount++;

                log.info(
                    `Verified "${email}" - Reachability: ${reachability ?? 'unknown'} | Deliverable: ${result.is_valid}`,
                );
            }

            return result;
        },
        (completed, total) => {
            void updateProgressStatus(completed, total);
        },
    );

    // Push all requested emails to dataset (including duplicates if originally provided)
    for (const email of cleanEmails) {
        const cached = verificationCache.get(email.toLowerCase());
        const datasetItem: Record<string, unknown> = {
            email,
            is_valid: cached?.is_valid ?? false,
            ...(cached?.result || {}),
            ...(cached?.error ? { error: cached.error } : {}),
            attempts: cached?.attempts ?? 1,
        };
        await batchWriter.push(datasetItem);
    }

    // Flush any pending dataset items
    await batchWriter.close();

    // Generate comprehensive summary
    const summary = {
        totalInputs: cleanEmails.length,
        uniqueEmails: uniqueEmails.length,
        safe: safeCount,
        risky: riskyCount,
        invalid: invalidCount,
        unknown: unknownCount,
        failed: failedCount,
        successRate:
            cleanEmails.length > 0
                ? Number((((cleanEmails.length - failedCount) / cleanEmails.length) * 100).toFixed(2))
                : 0,
    };

    await Actor.setValue('SUMMARY', summary);
    await Actor.setStatusMessage(
        `Completed: ${cleanEmails.length} emails checked | Safe: ${safeCount}, Risky: ${riskyCount}, Invalid: ${invalidCount}, Unknown: ${unknownCount}`,
    );

    log.info('Email verification completed successfully!');
    log.info(
        `Summary: Total=${summary.totalInputs}, Safe=${summary.safe}, Risky=${summary.risky}, Invalid=${summary.invalid}, Unknown=${summary.unknown}, Failed=${summary.failed}`,
    );

    await Actor.exit();
});
