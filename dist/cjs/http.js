"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.HttpClient = void 0;
exports.segment = segment;
const errors_js_1 = require("./errors.js");
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE"]);
const READ_ONLY_POSTS = new Set(["/api/query"]);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_RETRY_DELAY_MS = 30000;
const HIDDEN_USERINFO = "***@";
const UNREADABLE_HINT = ". The browser hides the reason from a page on another origin: ElysianDB may have refused the request, " +
    "may not allow this page (server.http.cors.allowedOrigins), or may be unreachable";
const LOGIN_TOKEN = /edbs_[\w.~+/=-]+/g;
const STATUS_HINTS = {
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
class HttpClient {
    constructor(options) {
        if (!options.url) {
            throw new TypeError("ElysianDB: the server URL is required, for example createClient(\"http://localhost:8089\")");
        }
        this.baseUrl = options.url.replace(/\/+$/, "");
        this.options = options;
        Object.defineProperties(this, { baseUrl: { enumerable: false }, options: { enumerable: false } });
    }
    async request(method, path, options = {}) {
        const response = await this.send(method, path, options);
        return response.data;
    }
    async send(method, path, options = {}) {
        var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q, _r, _s, _t;
        const url = this.buildUrl(path, options.query);
        const retries = Math.max(0, (_b = (_a = options.retries) !== null && _a !== void 0 ? _a : this.options.retries) !== null && _b !== void 0 ? _b : 0);
        const canRetry = IDEMPOTENT_METHODS.has(method) || (method === "POST" && READ_ONLY_POSTS.has(path));
        const timeout = (_c = options.timeout) !== null && _c !== void 0 ? _c : this.options.timeout;
        const fetchImpl = (_d = this.options.fetch) !== null && _d !== void 0 ? _d : globalThis.fetch;
        if (typeof fetchImpl !== "function") {
            throw new TypeError("ElysianDB: no fetch implementation found, pass one with the `fetch` option");
        }
        for (let attempt = 0;; attempt++) {
            const { body, contentType } = encodeBody(options.body);
            const headers = {
                Accept: "application/json",
                ...this.options.headers,
                ...(options.auth === false ? {} : this.options.authHeaders()),
                ...(contentType ? { "Content-Type": contentType } : {}),
                ...(options.requestId ? { "X-Request-Id": options.requestId } : {}),
                ...options.headers,
            };
            await ((_f = (_e = this.options).onRequest) === null || _f === void 0 ? void 0 : _f.call(_e, { method, url: this.displayUrl(url), headers, attempt }));
            const authorization = readAuthorization(headers);
            const sentLoginToken = authorization === null || authorization === void 0 ? void 0 : authorization.startsWith("Bearer edbs_");
            const controller = new AbortController();
            let timedOut = false;
            const timer = timeout ? setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, timeout) : undefined;
            const onCallerAbort = () => controller.abort();
            if ((_g = options.signal) === null || _g === void 0 ? void 0 : _g.aborted)
                controller.abort();
            (_h = options.signal) === null || _h === void 0 ? void 0 : _h.addEventListener("abort", onCallerAbort);
            const init = { method, headers, body, signal: controller.signal, redirect: "manual" };
            if (this.options.credentials)
                init.credentials = this.options.credentials;
            const started = Date.now();
            let response;
            let payload;
            try {
                response = await fetchImpl(url, init);
                payload = response.ok
                    ? await readBody(response, method === "HEAD" ? "text" : options.responseType)
                    : await readBody(response, "json");
            }
            catch (cause) {
                if (timedOut) {
                    throw this.createError({
                        code: "TIMEOUT",
                        message: `${method} ${path} timed out after ${timeout} ms`,
                        method,
                        url,
                        cause,
                    }, sentLoginToken);
                }
                if ((_j = options.signal) === null || _j === void 0 ? void 0 : _j.aborted) {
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
                    requestId: (_k = response === null || response === void 0 ? void 0 : response.headers.get("X-Request-Id")) !== null && _k !== void 0 ? _k : undefined,
                    cause,
                }, sentLoginToken);
            }
            finally {
                if (timer)
                    clearTimeout(timer);
                (_l = options.signal) === null || _l === void 0 ? void 0 : _l.removeEventListener("abort", onCallerAbort);
            }
            await ((_o = (_m = this.options).onResponse) === null || _o === void 0 ? void 0 : _o.call(_m, {
                method,
                url: this.displayUrl(url),
                status: response.status,
                headers: response.headers,
                durationMs: Date.now() - started,
                attempt,
            }));
            if (response.ok) {
                return { data: payload, status: response.status, headers: response.headers };
            }
            if (response.type === "opaqueredirect" || REDIRECT_STATUSES.has(response.status)) {
                const location = response.headers.get("Location");
                throw this.createError({
                    code: "HTTP_ERROR",
                    message: `${method} ${path} was redirected${response.status ? ` (${response.status})` : ""}${location ? ` to ${location}` : ""}: the client does not follow redirects, check the URL of the server`,
                    method,
                    url,
                    status: response.status,
                    data: payload,
                    requestId: (_p = response.headers.get("X-Request-Id")) !== null && _p !== void 0 ? _p : undefined,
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
            const detail = (_q = (0, errors_js_1.describeErrorBody)(payload)) !== null && _q !== void 0 ? _q : STATUS_HINTS[response.status];
            const error = this.createError({
                code: "HTTP_ERROR",
                message: `${method} ${path} failed with status ${response.status}${detail ? `: ${detail}` : ""}`,
                method,
                url,
                status: response.status,
                data: payload,
                requestId: (_r = response.headers.get("X-Request-Id")) !== null && _r !== void 0 ? _r : undefined,
                retryAfter,
            });
            if (response.status === 401 && path.split("?")[0] !== "/metrics")
                (_t = (_s = this.options).onUnauthorized) === null || _t === void 0 ? void 0 : _t.call(_s, authorization);
            throw error;
        }
    }
    buildUrl(path, query) {
        let qs = "";
        if (query instanceof URLSearchParams) {
            qs = query.toString();
        }
        else if (query) {
            const params = new URLSearchParams();
            for (const key of Object.keys(query)) {
                const value = query[key];
                if (value !== undefined && value !== null)
                    params.set(key, String(value));
            }
            qs = params.toString();
        }
        return `${this.baseUrl}${path}${qs ? `?${qs}` : ""}`;
    }
    /** @internal */
    createError(init, hideCause) {
        const data = typeof init.data === "string" ? this.redact(init.data) : redactData(init.data);
        return new errors_js_1.ElysianDBError({
            ...init,
            message: this.redact(init.message),
            url: this.displayUrl(init.url),
            data,
            cause: this.redactCause(init.cause, hideCause),
        });
    }
    displayUrl(url) {
        return url.startsWith(this.baseUrl)
            ? plainAddress(this.baseUrl) + url.slice(this.baseUrl.length)
            : this.redact(url);
    }
    redact(text) {
        let plain = text;
        for (const address of addressForms(this.baseUrl))
            plain = plain.split(address).join(plainAddress(address));
        return redactTokens(plain.replace(/(https?:[/\\]*|:\/\/|\s\/\/)(?!\*\*\*@)[^\s/\\?#]{0,1000}@/gi, "$1"));
    }
    redactCause(cause, hide) {
        if (cause === undefined || (!hide && plainAddress(this.baseUrl) === this.baseUrl))
            return cause;
        const copy = new Error(this.redact(cause instanceof Error ? cause.message : String(cause)));
        if (cause instanceof Error)
            copy.name = cause.name;
        const code = errorCode(cause);
        if (code !== undefined)
            Object.assign(copy, { code });
        const innerCode = errorCode(cause === null || cause === void 0 ? void 0 : cause.cause);
        if (innerCode !== undefined) {
            Object.assign(copy, { cause: Object.assign(new Error(String(innerCode)), { code: innerCode }) });
        }
        return copy;
    }
    backoff(attempt) {
        var _a;
        return Math.min(((_a = this.options.retryDelay) !== null && _a !== void 0 ? _a : 300) * 2 ** attempt, MAX_RETRY_DELAY_MS);
    }
}
exports.HttpClient = HttpClient;
function splitAddress(url) {
    if (/^\s*[/\\](?![/\\])/.test(url))
        return undefined;
    const match = /^(\s*(?:https?:[/\\]*|[a-z][a-z0-9+.-]*:\/\/|[/\\]{2,})?)([\s\S]*)@([\s\S]*)$/i.exec(url);
    return match ? { start: match[1], userinfo: match[2], rest: match[3] } : undefined;
}
function plainAddress(url) {
    const parts = splitAddress(url);
    if (!parts)
        return url;
    return parts.start + (/[/\\?#]/.test(parts.userinfo) ? HIDDEN_USERINFO : "") + parts.rest;
}
function addressForms(url) {
    const parts = splitAddress(url);
    if (!parts)
        return [];
    const forms = [url, `//${parts.userinfo}@`];
    try {
        return [...forms, new URL(url).href.replace(/\/+$/, "")];
    }
    catch {
        return forms;
    }
}
function isOnAnotherOrigin(url) {
    const page = globalThis.location;
    if (!(page === null || page === void 0 ? void 0 : page.origin))
        return false;
    try {
        return new URL(url, page.href).origin !== page.origin;
    }
    catch {
        return false;
    }
}
function redactTokens(text) {
    return text.replace(LOGIN_TOKEN, "edbs_***");
}
function redactData(data) {
    if (!data || typeof data !== "object")
        return data;
    const text = JSON.stringify(data);
    return text.includes("edbs_") ? JSON.parse(redactTokens(text)) : data;
}
function readAuthorization(headers) {
    const values = Object.keys(headers)
        .filter((key) => key.toLowerCase() === "authorization")
        .map((key) => headers[key]);
    return values.length > 0 ? values.join(", ") : undefined;
}
function errorCode(error) {
    const code = error === null || error === void 0 ? void 0 : error.code;
    return typeof code === "string" || typeof code === "number" ? code : undefined;
}
function encodeBody(body) {
    if (body === undefined)
        return {};
    if (typeof body === "string" ||
        body instanceof ArrayBuffer ||
        ArrayBuffer.isView(body) ||
        (typeof Blob !== "undefined" && body instanceof Blob) ||
        (typeof FormData !== "undefined" && body instanceof FormData) ||
        (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams)) {
        return { body: body };
    }
    return { body: JSON.stringify(body), contentType: "application/json" };
}
async function readBody(response, type = "json") {
    if (type === "bytes") {
        return new Uint8Array(await response.arrayBuffer());
    }
    const text = await response.text();
    if (type === "text")
        return text;
    if (!text)
        return undefined;
    try {
        return JSON.parse(text);
    }
    catch {
        return text;
    }
}
function parseRetryAfter(value) {
    if (!value)
        return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds))
        return Math.max(0, seconds);
    const date = Date.parse(value);
    if (Number.isNaN(date))
        return undefined;
    return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}
function sleep(ms) {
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
function segment(value, label) {
    if (typeof value !== "string" || value === "") {
        throw new TypeError(`ElysianDB: invalid ${label} ${JSON.stringify(value)}: it must be a non-empty string`);
    }
    if (value === "." || value === "..") {
        throw new TypeError(`ElysianDB: invalid ${label} "${value}": fetch removes "." and ".." from URL paths`);
    }
    if (!PATH_SEGMENT.test(value)) {
        throw new TypeError(`ElysianDB: invalid ${label} ${JSON.stringify(value)}: ElysianDB only reads back path segments ` +
            `made of letters, digits and ${PATH_SEGMENT_PUNCTUATION}`);
    }
    return value;
}
