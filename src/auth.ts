import type { HttpClient } from "./http.js";
import type { User } from "./types.js";

/**
 * Credentials sent with every request, one per ElysianDB authentication mode:
 *
 * - `{ token }` for `token` mode (`Authorization: Bearer <token>`)
 * - `{ username, password }` for `basic` mode (`Authorization: Basic ...`)
 * - `{ session }` for `user` mode, to reuse a session opened earlier with `auth.login()`
 */
export type AuthCredentials =
    | { token: string }
    | { username: string; password: string }
    | { session: string };

export type AuthMode = "none" | "token" | "basic" | "session";

export interface LoginOptions {
    /**
     * Asks for a login token instead of the session cookie, for a page served from another domain than
     * the database. Needs ElysianDB 0.5.0 or later.
     */
    token?: boolean;
}

type LoginTokenCredentials = { loginToken: string; expiresAt?: number };

export const SESSION_COOKIE = "edb_session";

/**
 * Holds the credentials of the client (`db.auth`) and runs the `user` mode session flow.
 */
export class AuthClient {
    private credentials?: AuthCredentials | LoginTokenCredentials;
    private loggedIn = false;
    private readonly listeners = new Set<(auth: AuthClient) => void>();
    private http!: HttpClient;

    constructor(credentials?: AuthCredentials) {
        this.credentials = credentials;
        Object.defineProperty(this, "credentials", { enumerable: false });
    }

    /** @internal */
    attach(http: HttpClient): void {
        this.http = http;
    }

    /** The kind of credentials the client sends. */
    get mode(): AuthMode {
        const credentials = this.credentials;
        if (!credentials) return this.loggedIn ? "session" : "none";
        if ("token" in credentials) return "token";
        if ("session" in credentials || "loginToken" in credentials) return "session";
        return "basic";
    }

    /**
     * The session ID of `user` mode, when it is known: after `login()` on Node.js, Bun and Deno, or
     * when it was given with `useSession()`. Browsers keep the session cookie themselves: it stays `undefined` there.
     */
    get session(): string | undefined {
        return this.credentials && "session" in this.credentials ? this.credentials.session : undefined;
    }

    /** When the login token of `login()` with `{ token: true }` expires, as announced by the server. */
    get expiresAt(): Date | undefined {
        const credentials = this.credentials;
        if (!credentials || !("loginToken" in credentials) || credentials.expiresAt === undefined) return undefined;
        return new Date(credentials.expiresAt);
    }

    /** Sends `Authorization: Bearer <token>` (`token` mode). */
    useToken(token: string): void {
        this.set({ token });
    }

    /** Sends `Authorization: Basic ...` (`basic` mode). */
    useBasic(username: string, password: string): void {
        this.set({ username, password });
    }

    /** Sends the session cookie of a session opened earlier (`user` mode). */
    useSession(session: string): void {
        this.set({ session });
    }

    /** Stops sending credentials. Use `logout()` to also end a `user` mode session on the server. */
    clear(): void {
        this.loggedIn = false;
        this.set(undefined);
    }

    /** Calls `listener` whenever the credentials change. Returns a function that removes the listener. */
    onChange(listener: (auth: AuthClient) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /**
     * Opens a session (`user` mode) and sends it with the next requests.
     * Only admin users can log in. Repeated failures get `429` with `retryAfter` set on the error.
     */
    async login(username: string, password: string, options?: LoginOptions): Promise<User> {
        if (options?.token) return this.loginForToken(username, password);

        const response = await this.http.send<User>("POST", "/api/security/login", {
            body: { username, password },
            auth: false,
        });

        const session = readSessionCookie(response.headers);
        this.loggedIn = true;
        this.set(session ? { session } : undefined);

        return response.data;
    }

    /**
     * Ends the current session (`user` mode) and clears the credentials of the client, even when it throws.
     *
     * When the error message says `the session is closed` (`503` or `507`, ElysianDB 0.5.0 and later), the server
     * could not save this: the session may become valid again if the server restarts, until it expires. Do not call
     * `logout()` again: it would get a `401`. Once the server can write again, log in again before it restarts, or
     * change the password.
     *
     * After any other `503`, such as `server busy`, the session was not closed: it stays valid until it expires or
     * the password changes.
     */
    async logout(): Promise<void> {
        const sent = this.credentials;
        try {
            await this.http.request("POST", "/api/security/logout");
        } finally {
            if (!sent || !("loginToken" in sent) || this.credentials === sent) this.clear();
        }
    }

    /** The user of the current session (`user` mode). */
    me(): Promise<User> {
        return this.http.request<User>("GET", "/api/security/me");
    }

    /** @internal Headers that carry the credentials. */
    headers(): Record<string, string> {
        const credentials = this.credentials;
        if (!credentials) return {};
        if ("token" in credentials) return { Authorization: `Bearer ${credentials.token}` };
        if ("loginToken" in credentials) return { Authorization: `Bearer ${credentials.loginToken}` };
        if ("session" in credentials) return { Cookie: `${SESSION_COOKIE}=${credentials.session}` };
        return { Authorization: `Basic ${base64(`${credentials.username}:${credentials.password}`)}` };
    }

    /** @internal */
    unauthorized(authorization: string | undefined): void {
        const credentials = this.credentials;
        if (!credentials || !("loginToken" in credentials)) return;
        if (authorization === `Bearer ${credentials.loginToken}`) this.clear();
    }

    private async loginForToken(username: string, password: string): Promise<User> {
        const path = "/api/security/login";
        const response = await this.http.send<unknown>("POST", path, {
            body: { username, password, token: true },
            auth: false,
        });
        const failure = {
            method: "POST",
            url: this.http.buildUrl(path),
            requestId: response.headers.get("X-Request-Id") ?? undefined,
        };

        const data = response.data;
        if (!data || typeof data !== "object" || Array.isArray(data)) {
            throw this.http.createError({
                ...failure,
                code: "NETWORK_ERROR",
                message: `POST ${path} received a truncated or invalid response`,
            });
        }

        const { username: name, role, token, expires_at } = data as User & { token?: unknown; expires_at?: unknown };
        if (typeof token !== "string" || !token) {
            let message = `POST ${path} did not return a token: login with { token: true } needs ElysianDB 0.5.0 or later`;
            let cause: unknown;
            try {
                await this.closeCookieSession(readSessionCookie(response.headers));
            } catch (error) {
                message += ". The cookie session opened by the server could not be closed: it stays open until it expires";
                cause = error;
            }
            throw this.http.createError({ ...failure, code: "UNSUPPORTED", status: response.status, message, cause });
        }

        const expiresAt = typeof expires_at === "number" ? new Date(expires_at * 1000).getTime() : NaN;
        this.set({ loginToken: token, expiresAt: Number.isNaN(expiresAt) ? undefined : expiresAt });

        return { username: name, role };
    }

    private async closeCookieSession(session: string | undefined): Promise<void> {
        await this.http.request("POST", "/api/security/logout", {
            auth: false,
            headers: session ? { Cookie: `${SESSION_COOKIE}=${session}` } : undefined,
        });
    }

    private set(credentials: AuthCredentials | LoginTokenCredentials | undefined): void {
        this.credentials = credentials;
        for (const listener of this.listeners) listener(this);
    }
}

function readSessionCookie(headers: Headers): string | undefined {
    const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
    const values = typeof getSetCookie === "function"
        ? getSetCookie.call(headers)
        : [headers.get("set-cookie") ?? ""];

    for (const value of values) {
        const match = new RegExp(`(?:^|[;,]\\s*)${SESSION_COOKIE}=([^;,\\s]+)`).exec(value);
        if (match) return match[1];
    }

    return undefined;
}

function base64(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}
