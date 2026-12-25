import type { HttpClient } from "./http.js";
import type { User } from "./types.js";
/**
 * Credentials sent with every request, one per ElysianDB authentication mode:
 *
 * - `{ token }` for `token` mode (`Authorization: Bearer <token>`)
 * - `{ username, password }` for `basic` mode (`Authorization: Basic ...`)
 * - `{ session }` for `user` mode, to reuse a session opened earlier with `auth.login()`
 */
export type AuthCredentials = {
    token: string;
} | {
    username: string;
    password: string;
} | {
    session: string;
};
export type AuthMode = "none" | "token" | "basic" | "session";
export interface LoginOptions {
    /**
     * Asks for a login token instead of the session cookie, for a page served from another domain than
     * the database. Needs ElysianDB 0.5.0 or later.
     */
    token?: boolean;
}
export declare const SESSION_COOKIE = "edb_session";
/**
 * Holds the credentials of the client (`db.auth`) and runs the `user` mode session flow.
 */
export declare class AuthClient {
    private credentials?;
    private loggedIn;
    private readonly listeners;
    private http;
    constructor(credentials?: AuthCredentials);
    /** @internal */
    attach(http: HttpClient): void;
    /** The kind of credentials the client sends. */
    get mode(): AuthMode;
    /**
     * The session ID of `user` mode, when it is known: after `login()` on Node.js, Bun and Deno, or
     * when it was given with `useSession()`. Browsers keep the session cookie themselves: it stays `undefined` there.
     */
    get session(): string | undefined;
    /** When the login token of `login()` with `{ token: true }` expires, as announced by the server. */
    get expiresAt(): Date | undefined;
    /** Sends `Authorization: Bearer <token>` (`token` mode). */
    useToken(token: string): void;
    /** Sends `Authorization: Basic ...` (`basic` mode). */
    useBasic(username: string, password: string): void;
    /** Sends the session cookie of a session opened earlier (`user` mode). */
    useSession(session: string): void;
    /** Stops sending credentials. Use `logout()` to also end a `user` mode session on the server. */
    clear(): void;
    /** Calls `listener` whenever the credentials change. Returns a function that removes the listener. */
    onChange(listener: (auth: AuthClient) => void): () => void;
    /**
     * Opens a session (`user` mode) and sends it with the next requests.
     * Only admin users can log in. Repeated failures get `429` with `retryAfter` set on the error.
     */
    login(username: string, password: string, options?: LoginOptions): Promise<User>;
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
    logout(): Promise<void>;
    /** The user of the current session (`user` mode). */
    me(): Promise<User>;
    /** @internal Headers that carry the credentials. */
    headers(): Record<string, string>;
    /** @internal */
    unauthorized(authorization: string | undefined): void;
    private loginForToken;
    private closeCookieSession;
    private set;
}
