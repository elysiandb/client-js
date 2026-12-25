import { describeErrorBody, ElysianDBError, ElysianDBErrorInit } from "./errors.js";

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "DELETE";

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
    /** Query string parameters. `undefined` and `null` values are skipped. */
    query?: Record<string, QueryValue> | URLSearchParams;
    /** Request body. Plain objects and arrays are sent as JSON; strings, bytes, `Blob` and `FormData` as they are. */
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    /** Overrides the client `timeout` for this request, in milliseconds. */
    timeout?: number;
    /** Overrides the client `retries` for this request. */
    retries?: number;
    /** Sent as `X-Request-Id`, which ElysianDB writes in its logs. */
    requestId?: string;
    /** How to read the response body. Default `"json"` (falls back to text when the body is not JSON). */
    responseType?: "json" | "text" | "bytes";
    /** Set to `false` to send the request without credentials. */
    auth?: boolean;
}

export interface HttpResponse<T> {
    data: T;
    status: number;
    headers: Headers;
}

export interface RequestContext {
    method: HttpMethod;
    /** URL of the request. */
    url: string;
    /** Headers about to be sent. Hooks may change them. */
    headers: Record<string, string>;
    attempt: number;
}

export interface ResponseContext {
    method: HttpMethod;
    /** URL of the request. */
    url: string;
    status: number;
    headers: Headers;
    durationMs: number;
    attempt: number;
}

export interface HttpClientOptions {
    url: string;
    headers?: Record<string, string>;
    fetch?: typeof fetch;
    timeout?: number;
    retries?: number;
    retryDelay?: number;
    credentials?: RequestCredentials;
    onRequest?: (context: RequestContext) => void | Promise<void>;
    onResponse?: (context: ResponseContext) => void | Promise<void>;
    authHeaders: () => Record<string, string>;
    onUnauthorized?: (authorization: string | undefined) => void;
}

const IDEMPOTENT_METHODS = new Set<HttpMethod>(["GET", "HEAD", "PUT", "DELETE"]);
const READ_ONLY_POSTS = new Set(["/api/query"]);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_RETRY_DELAY_MS = 30_000;
const HIDDEN_USERINFO = "***@";
const UNREADABLE_HINT =
    ". The browser hides the reason from a page on another origin: ElysianDB may have refused the request, " +
    "may not allow this page (server.http.cors.allowedOrigins), or may be unreachable";
const LOGIN_TOKEN = /edbs_[\w.~+/=-]+/g;

const STATUS_HINTS: Record<number, string> = {
    400: "bad request",
    401: "authentication required or invalid credentials",
    403: "forbidden",
    404: "not found",
    409: "conflict",
    413: "request body too large",
    429: "too many requests",
    431: "request headers too large",
    500: "internal server error",
    503: "service unavailable",
    507: "insufficient storage, ElysianDB cannot store more data",
};

export class HttpClient {
    readonly baseUrl: string;
    private readonly options: HttpClientOptions;

    constructor(options: HttpClientOptions) {
        if (!options.url) {
            throw new TypeError("ElysianDB: the server URL is required, for example createClient(\"http://localhost:8089\")");
        }

        this.baseUrl = options.url.replace(/\/+$/, "");
        this.options = options;
        Object.defineProperties(this, { baseUrl: { enumerable: false }, options: { enumerable: false } });
    }

    async request<T = unknown>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> {
        const response = await this.send<T>(method, path, options);
        return response.data;
    }

    async send<T = unknown>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<HttpResponse<T>> {
        const url = this.buildUrl(path, options.query);
        const retries = Math.max(0, options.retries ?? this.options.retries ?? 0);
        const canRetry = IDEMPOTENT_METHODS.has(method) || (method === "POST" && READ_ONLY_POSTS.has(path));
        const timeout = options.timeout ?? this.options.timeout;
        const fetchImpl = this.options.fetch ?? globalThis.fetch;

        if (typeof fetchImpl !== "function") {
            throw new TypeError("ElysianDB: no fetch implementation found, pass one with the `fetch` option");
        }

        for (let attempt = 0; ; attempt++) {
            const { body, contentType } = encodeBody(options.body);
            const headers: Record<string, string> = {
                Accept: "application/json",
                ...this.options.headers,
                ...(options.auth === false ? {} : this.options.authHeaders()),
                ...(contentType ? { "Content-Type": contentType } : {}),
                ...(options.requestId ? { "X-Request-Id": options.requestId } : {}),
                ...options.headers,
            };

            await this.options.onRequest?.({ method, url: this.displayUrl(url), headers, attempt });

            const authorization = readAuthorization(headers);
            const sentLoginToken = authorization?.startsWith("Bearer edbs_");

            const controller = new AbortController();
            let timedOut = false;
            const timer = timeout ? setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, timeout) : undefined;
            const onCallerAbort = () => controller.abort();
            if (options.signal?.aborted) controller.abort();
            options.signal?.addEventListener("abort", onCallerAbort);

            const init: RequestInit = { method, headers, body, signal: controller.signal, redirect: "manual" };
            if (this.options.credentials) init.credentials = this.options.credentials;

            const started = Date.now();
            let response: Response | undefined;
            let payload: unknown;

            try {
                response = await fetchImpl(url, init);
                payload = response.ok
                    ? await readBody(response, method === "HEAD" ? "text" : options.responseType)
                    : await readBody(response, "json");
            } catch (cause) {
                if (timedOut) {
                    throw this.createError({
                        code: "TIMEOUT",
                        message: `${method} ${path} timed out after ${timeout} ms`,
                        method,
                        url,
                        cause,
                    }, sentLoginToken);
                }

                if (options.signal?.aborted) {
                    const message = `${method} ${path} was aborted`;
                    throw this.createError({ code: "ABORTED", message, method, url, cause }, sentLoginToken);
                }

                if (canRetry && attempt < retries) {
                    await sleep(this.backoff(attempt));
                    continue;
                }

                const reason = cause instanceof Error ? cause.message : String(cause);
                const unreadable = !response && isOnAnotherOrigin(this.baseUrl);
                const failure = response
                    ? `received only part of the response from ${this.baseUrl}`
                    : `${unreadable ? "got no readable answer from" : "could not reach"} ElysianDB at ${this.baseUrl}`;
                throw this.createError({
                    code: "NETWORK_ERROR",
                    message: `${method} ${path} ${failure}: ${reason}${unreadable ? UNREADABLE_HINT : ""}`,
                    method,
                    url,
                    requestId: response?.headers.get("X-Request-Id") ?? undefined,
                    cause,
                }, sentLoginToken);
            } finally {
                if (timer) clearTimeout(timer);
                options.signal?.removeEventListener("abort", onCallerAbort);
            }

            await this.options.onResponse?.({
                method,
                url: this.displayUrl(url),
                status: response.status,
                headers: response.headers,
                durationMs: Date.now() - started,
                attempt,
            });

            if (response.ok) {
                return { data: payload as T, status: response.status, headers: response.headers };
            }

            if (response.type === "opaqueredirect" || REDIRECT_STATUSES.has(response.status)) {
                const location = response.headers.get("Location");
                throw this.createError({
                    code: "HTTP_ERROR",
                    message: `${method} ${path} was redirected${response.status ? ` (${response.status})` : ""}${
                        location ? ` to ${location}` : ""
                    }: the client does not follow redirects, check the URL of the server`,
                    method,
                    url,
                    status: response.status,
                    data: payload,
                    requestId: response.headers.get("X-Request-Id") ?? undefined,
                });
            }

            const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
            if (canRetry && attempt < retries && RETRYABLE_STATUSES.has(response.status)) {
                const delay = retryAfter !== undefined ? retryAfter * 1000 : this.backoff(attempt);
                if (delay <= MAX_RETRY_DELAY_MS) {
                    await sleep(delay);
                    continue;
                }
            }

            const detail = describeErrorBody(payload) ?? STATUS_HINTS[response.status];
            const error = this.createError({
                code: "HTTP_ERROR",
                message: `${method} ${path} failed with status ${response.status}${detail ? `: ${detail}` : ""}`,
                method,
                url,
                status: response.status,
                data: payload,
                requestId: response.headers.get("X-Request-Id") ?? undefined,
                retryAfter,
            });
            if (response.status === 401 && path.split("?")[0] !== "/metrics") this.options.onUnauthorized?.(authorization);
            throw error;
        }
    }

    buildUrl(path: string, query?: RequestOptions["query"]): string {
        let qs = "";
        if (query instanceof URLSearchParams) {
            qs = query.toString();
        } else if (query) {
            const params = new URLSearchParams();
            for (const key of Object.keys(query)) {
                const value = query[key];
                if (value !== undefined && value !== null) params.set(key, String(value));
            }
            qs = params.toString();
        }

        return `${this.baseUrl}${path}${qs ? `?${qs}` : ""}`;
    }

    /** @internal */
    createError(init: ElysianDBErrorInit, hideCause?: boolean): ElysianDBError {
        const data = typeof init.data === "string" ? this.redact(init.data) : redactData(init.data);

        return new ElysianDBError({
            ...init,
            message: this.redact(init.message),
            url: this.displayUrl(init.url),
            data,
            cause: this.redactCause(init.cause, hideCause),
        });
    }

    private displayUrl(url: string): string {
        return url.startsWith(this.baseUrl)
            ? plainAddress(this.baseUrl) + url.slice(this.baseUrl.length)
            : this.redact(url);
    }

    private redact(text: string): string {
        let plain = text;
        for (const address of addressForms(this.baseUrl)) plain = plain.split(address).join(plainAddress(address));
        return redactTokens(plain.replace(/(https?:[/\\]*|:\/\/|\s\/\/)(?!\*\*\*@)[^\s/\\?#]{0,1000}@/gi, "$1"));
    }

    private redactCause(cause: unknown, hide?: boolean): unknown {
        if (cause === undefined || (!hide && plainAddress(this.baseUrl) === this.baseUrl)) return cause;

        const copy = new Error(this.redact(cause instanceof Error ? cause.message : String(cause)));
        if (cause instanceof Error) copy.name = cause.name;

        const code = errorCode(cause);
        if (code !== undefined) Object.assign(copy, { code });

        const innerCode = errorCode((cause as { cause?: unknown } | null)?.cause);
        if (innerCode !== undefined) {
            Object.assign(copy, { cause: Object.assign(new Error(String(innerCode)), { code: innerCode }) });
        }

        return copy;
    }

    private backoff(attempt: number): number {
        return Math.min((this.options.retryDelay ?? 300) * 2 ** attempt, MAX_RETRY_DELAY_MS);
    }
}

function splitAddress(url: string): { start: string; userinfo: string; rest: string } | undefined {
    if (/^\s*[/\\](?![/\\])/.test(url)) return undefined;

    const match = /^(\s*(?:https?:[/\\]*|[a-z][a-z0-9+.-]*:\/\/|[/\\]{2,})?)([\s\S]*)@([\s\S]*)$/i.exec(url);
    return match ? { start: match[1], userinfo: match[2], rest: match[3] } : undefined;
}

function plainAddress(url: string): string {
    const parts = splitAddress(url);
    if (!parts) return url;
    return parts.start + (/[/\\?#]/.test(parts.userinfo) ? HIDDEN_USERINFO : "") + parts.rest;
}

function addressForms(url: string): string[] {
    const parts = splitAddress(url);
    if (!parts) return [];

    const forms = [url, `//${parts.userinfo}@`];
    try {
        return [...forms, new URL(url).href.replace(/\/+$/, "")];
    } catch {
        return forms;
    }
}

function isOnAnotherOrigin(url: string): boolean {
    const page = (globalThis as { location?: { href: string; origin: string } }).location;
    if (!page?.origin) return false;

    try {
        return new URL(url, page.href).origin !== page.origin;
    } catch {
        return false;
    }
}

function redactTokens(text: string): string {
    return text.replace(LOGIN_TOKEN, "edbs_***");
}

function redactData(data: unknown): unknown {
    if (!data || typeof data !== "object") return data;

    const text = JSON.stringify(data);
    return text.includes("edbs_") ? JSON.parse(redactTokens(text)) : data;
}

function readAuthorization(headers: Record<string, string>): string | undefined {
    const values = Object.keys(headers)
        .filter((key) => key.toLowerCase() === "authorization")
        .map((key) => headers[key]);
    return values.length > 0 ? values.join(", ") : undefined;
}

function errorCode(error: unknown): string | number | undefined {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    return typeof code === "string" || typeof code === "number" ? code : undefined;
}

function encodeBody(body: unknown): { body?: BodyInit; contentType?: string } {
    if (body === undefined) return {};

    if (
        typeof body === "string" ||
        body instanceof ArrayBuffer ||
        ArrayBuffer.isView(body) ||
        (typeof Blob !== "undefined" && body instanceof Blob) ||
        (typeof FormData !== "undefined" && body instanceof FormData) ||
        (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams)
    ) {
        return { body: body as BodyInit };
    }

    return { body: JSON.stringify(body), contentType: "application/json" };
}

async function readBody(response: Response, type: RequestOptions["responseType"] = "json"): Promise<unknown> {
    if (type === "bytes") {
        return new Uint8Array(await response.arrayBuffer());
    }

    const text = await response.text();
    if (type === "text") return text;
    if (!text) return undefined;

    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

function parseRetryAfter(value: string | null): number | undefined {
    if (!value) return undefined;

    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds);

    const date = Date.parse(value);
    if (Number.isNaN(date)) return undefined;

    return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Characters of a path segment that ElysianDB reads back as they were written. */
const PATH_SEGMENT = /^[A-Za-z0-9\-_.!~*'():@$&+,;=]+$/;

/** Punctuation of `PATH_SEGMENT`, for error messages. */
const PATH_SEGMENT_PUNCTUATION = "- _ . ! ~ * ' ( ) : @ $ & + , ; =";

/**
 * Checks one path segment (entity name, ID, key...) and returns it unchanged.
 *
 * - `.` and `..` are rejected: `fetch` removes them from URLs, so `DELETE /api/books/.` would become
 *   `DELETE /api/books/`, which deletes the whole entity.
 * - Characters that need percent-encoding are rejected: ElysianDB decodes some path parameters and not
 *   others, so the value could be written but not read back (`PUT /kv/a%20b` stores the key `a%20b`).
 */
export function segment(value: string, label: string): string {
    if (typeof value !== "string" || value === "") {
        throw new TypeError(`ElysianDB: invalid ${label} ${JSON.stringify(value)}: it must be a non-empty string`);
    }

    if (value === "." || value === "..") {
        throw new TypeError(`ElysianDB: invalid ${label} "${value}": fetch removes "." and ".." from URL paths`);
    }

    if (!PATH_SEGMENT.test(value)) {
        throw new TypeError(
            `ElysianDB: invalid ${label} ${JSON.stringify(value)}: ElysianDB only reads back path segments ` +
                `made of letters, digits and ${PATH_SEGMENT_PUNCTUATION}`,
        );
    }

    return value;
}
