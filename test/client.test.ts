import assert from "node:assert/strict";
import { createServer, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { inspect } from "node:util";
import { and, createClient, ElysianDB, ElysianDBError, or, toQueryString } from "../src/index.js";
import type { KeptCopy } from "../src/index.js";
import { toQueryFilter } from "../src/query.js";
import { client, empty, json, mockFetch, text } from "./helpers.js";

/** Waits until `condition` holds, for work that a method starts without awaiting it. */
async function until(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(condition(), "condition not met in time");
}

interface Book {
    id: string;
    title: string;
    year: number;
    tags?: string[];
}

describe("client setup", () => {
    it("strips trailing slashes from the URL", () => {
        assert.equal(createClient("http://localhost:8089///").url, "http://localhost:8089");
    });

    it("keeps the 0.0.x constructor working", () => {
        const db = new ElysianDB({ baseUrl: "http://localhost:8089", token: "secret" });
        assert.equal(db.url, "http://localhost:8089");
        assert.equal(db.auth.mode, "token");
    });

    it("requires a URL", () => {
        assert.throws(() => new ElysianDB({}), /server URL is required/);
    });
});

describe("authentication", () => {
    it("sends a bearer token", async () => {
        const { db, calls } = client([json([])], { auth: { token: "t0k3n" } });
        await db.entity("books").list();
        assert.equal(calls[0].headers.authorization, "Bearer t0k3n");
    });

    it("sends basic credentials encoded as UTF-8", async () => {
        const { db, calls } = client([json([])], { auth: { username: "zoé", password: "pässword" } });
        await db.entity("books").list();
        const encoded = calls[0].headers.authorization.replace("Basic ", "");
        assert.equal(Buffer.from(encoded, "base64").toString("utf8"), "zoé:pässword");
    });

    it("keeps the session cookie of login() and sends it afterwards", async () => {
        const login = json({ username: "admin", role: "admin" });
        Object.defineProperty(login, "headers", {
            value: new Headers({ "Set-Cookie": "edb_session=abc123; Path=/; HttpOnly; SameSite=Strict" }),
        });
        const { db, calls } = client([
            login,
            json({ username: "admin", role: "admin" }),
            empty(204),
        ]);
        const changes: string[] = [];
        db.auth.onChange((auth) => changes.push(auth.mode));

        const user = await db.auth.login("admin", "secret");
        assert.deepEqual(user, { username: "admin", role: "admin" });
        assert.equal(calls[0].headers.authorization, undefined);
        assert.deepEqual(JSON.parse(calls[0].body!), { username: "admin", password: "secret" });
        assert.equal(db.auth.mode, "session");
        assert.equal(db.auth.session, "abc123");

        await db.auth.me();
        assert.equal(calls[1].headers.cookie, "edb_session=abc123");

        await db.auth.logout();
        assert.equal(db.auth.mode, "none");
        assert.deepEqual(changes, ["session", "none"]);
    });

    it("switches credentials at runtime", async () => {
        const { db, calls } = client([json([]), json([])]);
        db.auth.useToken("a");
        await db.entity("x").list();
        db.auth.clear();
        await db.entity("x").list();
        assert.equal(calls[0].headers.authorization, "Bearer a");
        assert.equal(calls[1].headers.authorization, undefined);
    });

    it("never sends credentials to /health", async () => {
        const { db, calls } = client([empty(200, { "X-Elysian-Version": "0.4.0" })], { auth: { token: "t" } });
        assert.deepEqual(await db.health(), { ok: true, status: 200, version: "0.4.0" });
        assert.equal(calls[0].headers.authorization, undefined);
    });

    it("checks readiness without credentials", async () => {
        const { db, calls } = client(
            [
                json({ status: "ready" }, 200, { "X-Elysian-Version": "0.4.1" }),
                json({ status: "not ready" }, 503, { "X-Elysian-Version": "0.4.1" }),
            ],
            { auth: { token: "t" } },
        );
        assert.deepEqual(await db.ready(), { ok: true, status: 200, version: "0.4.1" });
        assert.deepEqual(await db.ready(), { ok: false, status: 503, version: null });
        assert.equal(calls[0].url.pathname, "/ready");
        assert.equal(calls[0].method, "GET");
        assert.equal(calls[0].headers.authorization, undefined);
    });

    it("never throws when the server cannot be reached for readiness", async () => {
        const db = createClient("http://db.test", {
            fetch: async () => {
                throw new TypeError("fetch failed");
            },
        });
        assert.deepEqual(await db.ready(), { ok: false, status: 0, version: null });
    });

    it("reads the server version with the credentials of the client", async () => {
        const { db, calls } = client([json({ instance: { version: "0.5.0" } })], { auth: { token: "t" } });
        assert.equal(await db.version(), "0.5.0");
        assert.equal(calls[0].method, "GET");
        assert.equal(calls[0].url.pathname, "/monitoring/overview");
        assert.equal(calls[0].headers.authorization, "Bearer t");
    });

    it("reports missing rights when reading the server version", async () => {
        const { db } = client([json({ error: "forbidden" }, 403), json({ instance: {} })]);
        await assert.rejects(db.version(), (error: ElysianDBError) => error.isForbidden);
        await assert.rejects(db.version(), /did not return the version of the server/);
    });
});

describe("pages on another origin", () => {
    async function onPage(href: string | undefined, url: string, reply: () => Promise<Response>): Promise<ElysianDBError> {
        const before = Object.getOwnPropertyDescriptor(globalThis, "location");
        const value = href === undefined ? undefined : new URL(href);
        Object.defineProperty(globalThis, "location", { value, configurable: true });
        try {
            return await failure(createClient(url, { fetch: reply as typeof fetch }).entity("books").update("1", { a: 1 }));
        } finally {
            if (before) Object.defineProperty(globalThis, "location", before);
            else delete (globalThis as { location?: unknown }).location;
        }
    }

    const refused = async () => {
        throw new TypeError("Failed to fetch");
    };

    it("does not claim that the server is unreachable when the browser hides the reason", async () => {
        const error = await onPage("https://admin.example.com/books", "https://name:pass@db.example.net", refused);
        assert.equal(error.code, "NETWORK_ERROR");
        assert.equal(error.status, 0);
        assert.equal(
            error.message,
            "PUT /api/books/1 got no readable answer from ElysianDB at https://db.example.net: Failed to fetch. " +
                "The browser hides the reason from a page on another origin: ElysianDB may have refused the request, " +
                "may not allow this page (server.http.cors.allowedOrigins), or may be unreachable",
        );
    });

    it("keeps the usual message on the same origin and outside browsers", async () => {
        for (const [href, url] of [
            ["https://db.example.net/admin", "https://db.example.net"],
            ["https://db.example.net/admin", "/proxy"],
            [undefined, "https://db.example.net"],
        ] as const) {
            const error = await onPage(href, url, refused);
            assert.equal(error.message, `PUT /api/books/1 could not reach ElysianDB at ${url}: Failed to fetch`);
        }
    });

    it("gives the status and the reason when the browser can read them", async () => {
        const reply = async () => json({ error: "disk full" }, 507);
        const error = await onPage("https://admin.example.com", "https://db.example.net", reply);
        assert.equal(error.status, 507);
        assert.equal(error.message, "PUT /api/books/1 failed with status 507: disk full");
    });
});

describe("login token", () => {
    const TOKEN = "edbs_abc.DEF-123~+/=";
    const EXPIRES_AT = 1_800_000_000;
    const USER = { username: "admin", role: "admin" };
    const UNSUPPORTED =
        "POST /api/security/login did not return a token: login with { token: true } needs ElysianDB 0.5.0 or later";
    const NOT_CLOSED = ". The cookie session opened by the server could not be closed: it stays open until it expires";

    const granted = (token = TOKEN, extra: Record<string, unknown> = { expires_at: EXPIRES_AT }) =>
        json({ ...USER, token, ...extra });
    const unauthorized = () => json({ error: "authentication required" }, 401);
    const logIn = (db: ElysianDB) => db.auth.login("admin", "secret", { token: true });

    function oldLogin(cookie?: string): Response {
        const response = json(USER);
        Object.defineProperty(response, "headers", {
            value: new Headers(cookie ? { "Set-Cookie": `edb_session=${cookie}; Path=/; HttpOnly` } : {}),
        });
        return response;
    }

    function watch(db: ElysianDB): string[] {
        const changes: string[] = [];
        db.auth.onChange((auth) => changes.push(auth.mode));
        return changes;
    }

    function held() {
        let release!: (response: Response) => void;
        const reply = new Promise<Response>((resolve) => (release = resolve));
        return { reply: () => reply, release };
    }

    function assertHidden(error: ElysianDBError) {
        const shown = [
            inspect(error, { depth: 10 }),
            JSON.stringify(error),
            error.message,
            String(error.stack),
            String(JSON.stringify(error.data)),
            inspect(error.cause, { depth: 10 }),
        ].join("\n");
        assert.ok(!shown.includes("abc.DEF"), `the token is shown in:\n${shown}`);
    }

    it("asks for a token and returns only the user", async () => {
        const { db, calls } = client([granted()]);
        const changes = watch(db);

        assert.deepEqual(await logIn(db), USER);
        assert.equal(calls[0].body, '{"username":"admin","password":"secret","token":true}');
        assert.equal(calls[0].headers.authorization, undefined);
        assert.deepEqual(changes, ["session"]);
    });

    it("sends the token as a bearer, without cookie", async () => {
        const { db, calls } = client([granted(), json(USER)]);
        await logIn(db);

        assert.deepEqual(await db.auth.me(), USER);
        assert.equal(calls[1].headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(calls[1].headers.cookie, undefined);
    });

    it("leaves login() without { token: true } unchanged", async () => {
        const { db, calls } = client([oldLogin("abc"), oldLogin("def"), oldLogin("ghi")]);

        await db.auth.login("admin", "secret");
        await db.auth.login("admin", "secret", {});
        await db.auth.login("admin", "secret", { token: false });

        for (const call of calls) assert.equal(call.body, '{"username":"admin","password":"secret"}');
        assert.equal(db.auth.session, "ghi");
        assert.equal(db.auth.expiresAt, undefined);
    });

    it("exposes the mode and the expiry, never the token", async () => {
        const { db } = client([granted()]);
        await logIn(db);

        assert.equal(db.auth.mode, "session");
        assert.equal(db.auth.session, undefined);
        assert.equal(db.auth.expiresAt!.getTime(), EXPIRES_AT * 1000);
        assert.notEqual(db.auth.expiresAt, db.auth.expiresAt);
        for (const value of [db, db.auth, { db }]) {
            assert.doesNotMatch(inspect(value, { depth: 10 }) + JSON.stringify(value), /edbs_/);
        }
    });

    it("has no expiry without a valid expires_at, and keeps an expired token", async () => {
        for (const extra of [{}, { expires_at: "1800000000" }, { expires_at: null }, { expires_at: 1e20 }]) {
            const { db } = client([granted(TOKEN, extra)]);
            await logIn(db);
            assert.equal(db.auth.expiresAt, undefined, JSON.stringify(extra));
            assert.equal(db.auth.mode, "session");
        }

        const { db, calls } = client([granted(TOKEN, { expires_at: 1 }), json(USER)]);
        await logIn(db);
        await db.auth.me();
        assert.equal(calls[1].headers.authorization, `Bearer ${TOKEN}`);
    });

    it("logs out and forgets the token", async () => {
        const { db, calls } = client([granted(), empty(204)]);
        await logIn(db);
        const changes = watch(db);

        await db.auth.logout();
        assert.equal(calls[1].url.pathname, "/api/security/logout");
        assert.equal(calls[1].headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(db.auth.mode, "none");
        assert.equal(db.auth.expiresAt, undefined);
        assert.deepEqual(changes, ["none"]);
    });

    it("calls onChange once when logout answers 401, and forgets the token after other failures", async () => {
        for (const status of [401, 500]) {
            const { db } = client([granted(), json({}, status)]);
            await logIn(db);
            const changes = watch(db);

            assert.equal((await failure(db.auth.logout())).status, status);
            assert.equal(db.auth.mode, "none");
            assert.deepEqual(changes, ["none"]);
        }
    });

    it("forgets the token on 401 and calls onChange once", async () => {
        const first = held();
        const second = held();
        const { db } = client([granted(), first.reply, second.reply]);
        await logIn(db);
        const changes = watch(db);

        const pending = [failure(db.auth.me()), failure(db.entity("books").list())];
        first.release(unauthorized());
        second.release(unauthorized());

        for (const error of await Promise.all(pending)) assert.equal(error.status, 401);
        assert.equal(db.auth.mode, "none");
        assert.equal(db.auth.expiresAt, undefined);
        assert.deepEqual(changes, ["none"]);
    });

    it("keeps the token when /metrics answers 401", async () => {
        for (const call of [
            (db: ElysianDB) => db.monitoring.metrics(),
            (db: ElysianDB) => db.request("GET", "/metrics"),
            (db: ElysianDB) => db.request("GET", "/metrics?name[]=up"),
        ]) {
            const { db, calls } = client([granted(), unauthorized(), json(USER)]);
            await logIn(db);
            const changes = watch(db);

            assert.equal((await failure(call(db))).status, 401);
            assert.equal(calls[1].url.pathname, "/metrics");
            assert.deepEqual(changes, []);
            await db.auth.me();
            assert.equal(calls[2].headers.authorization, `Bearer ${TOKEN}`);
        }
    });

    it("never retries a login", async () => {
        for (const status of [401, 503]) {
            for (const options of [undefined, { token: true }]) {
                const { db, calls } = client([json({ error: "no" }, status, { "Retry-After": "0" })], {
                    retries: 2,
                    retryDelay: 1,
                });
                const error = await failure(db.auth.login("admin", "secret", options));
                assert.equal(error.status, status);
                assert.equal(calls.length, 1);
            }
        }
    });

    it("keeps a newer token when an older request answers 401", async () => {
        const late = held();
        const { db, calls } = client([granted("edbs_old"), late.reply, granted("edbs_new"), json(USER)]);
        await logIn(db);
        const pending = failure(db.auth.me());
        await until(() => calls.length === 2);
        await logIn(db);
        const changes = watch(db);

        late.release(unauthorized());
        assert.equal((await pending).status, 401);
        assert.deepEqual(changes, []);
        await db.auth.me();
        assert.equal(calls[3].headers.authorization, "Bearer edbs_new");
    });

    it("decides from the header sent after onRequest", async () => {
        for (const [header, mode] of [
            ["Bearer other", "session"],
            [undefined, "none"],
        ] as const) {
            const { db } = client([granted(), unauthorized()], {
                onRequest: ({ url, headers }) => {
                    if (url.endsWith("/login")) return;
                    const value = header ?? headers.Authorization;
                    delete headers.Authorization;
                    headers.authorization = value;
                },
            });
            await logIn(db);
            await failure(db.auth.me());
            assert.equal(db.auth.mode, mode);
        }
    });

    it("keeps other credentials on 401", async () => {
        for (const auth of [{ token: TOKEN }, { username: "a", password: "b" }, { session: "s" }]) {
            const { db } = client([unauthorized()], { auth });
            const mode = db.auth.mode;
            const changes = watch(db);
            await failure(db.auth.me());
            assert.equal(db.auth.mode, mode);
            assert.deepEqual(changes, []);
        }

        const { db } = client([oldLogin(), unauthorized()]);
        await db.auth.login("admin", "secret");
        await failure(db.auth.me());
        assert.equal(db.auth.mode, "session");
    });

    it("keeps the token after a wrong password or a truncated login response", async () => {
        const { db, calls } = client([
            granted(),
            unauthorized(),
            text(`{"username":"admin","token":"${TOKEN}`),
            json([TOKEN]),
            text(""),
            json(USER),
        ]);
        await logIn(db);
        const changes = watch(db);

        assert.equal((await failure(logIn(db))).status, 401);
        for (let i = 0; i < 3; i++) {
            const error = await failure(logIn(db));
            assert.equal(error.code, "NETWORK_ERROR");
            assert.equal(error.message, "POST /api/security/login received a truncated or invalid response");
            assert.equal(error.data, undefined);
            assertHidden(error);
        }
        assert.deepEqual(changes, []);
        await db.auth.me();
        assert.equal(calls[5].headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(calls.length, 6);
    });

    it("closes the cookie session of an older server", async () => {
        for (const extra of [undefined, "", 12]) {
            const reply = oldLogin("new-session");
            if (extra !== undefined) {
                Object.defineProperty(reply, "text", { value: async () => JSON.stringify({ ...USER, token: extra }) });
            }
            const { db, calls } = client([reply, empty(204)], { auth: { session: "previous" } });
            const changes = watch(db);

            const error = await failure(logIn(db));
            assert.equal(error.code, "UNSUPPORTED");
            assert.equal(error.status, 200);
            assert.equal(error.message, UNSUPPORTED);
            assert.equal(error.data, undefined);
            assert.equal(error.cause, undefined);
            assert.equal(calls[1].url.pathname, "/api/security/logout");
            assert.equal(calls[1].headers.cookie, "edb_session=new-session");
            assert.equal(calls[1].headers.authorization, undefined);
            assert.equal(db.auth.session, "previous");
            assert.deepEqual(changes, []);
        }
    });

    it("lets the browser send a cookie it cannot read", async () => {
        const { db, calls } = client([oldLogin(), empty(204)]);
        assert.equal((await failure(logIn(db))).message, UNSUPPORTED);
        assert.equal(calls[1].url.pathname, "/api/security/logout");
        assert.equal(calls[1].headers.cookie, undefined);
        assert.equal(db.auth.mode, "none");
    });

    it("says when the cookie session could not be closed", async () => {
        const { db } = client([granted(), oldLogin("abc"), json({ error: "no" }, 500)]);
        await logIn(db);
        const changes = watch(db);

        const error = await failure(logIn(db));
        assert.equal(error.code, "UNSUPPORTED");
        assert.equal(error.status, 200);
        assert.equal(error.message, UNSUPPORTED + NOT_CLOSED);
        assert.equal((error.cause as ElysianDBError).status, 500);
        assert.equal(db.auth.mode, "session");
        assert.equal(db.auth.expiresAt!.getTime(), EXPIRES_AT * 1000);
        assert.deepEqual(changes, []);
    });

    it("masks tokens in error messages and data", async () => {
        for (const reply of [
            () => text(`bad token ${TOKEN}`, 400),
            () => json({ error: `bad token ${TOKEN}`, seen: [{ authorization: `Bearer ${TOKEN}` }] }, 400),
            () => json([{ field: "a", message: TOKEN }], 400),
            () => text(`see ${TOKEN}`, 308, { Location: `/x?t=${TOKEN}` }),
        ]) {
            const { db } = client([granted(), reply]);
            await logIn(db);
            const error = await failure(db.entity("books").list());
            assertHidden(error);
            assert.match(JSON.stringify(error.data), /edbs_\*\*\*/);
        }

        const { db } = client([json({ error: "no" }, 400)]);
        const plain = await failure(db.entity("books").list());
        assert.deepEqual(plain.data, { error: "no" });
    });

    it("hides the headers a custom fetch attaches to its error", async () => {
        for (const kind of ["NETWORK_ERROR", "TIMEOUT", "ABORTED"]) {
            const controller = new AbortController();
            const failing = (async (input: RequestInfo | URL, init: RequestInit) => {
                if (String(input).endsWith("/login")) return granted();
                const error = Object.assign(new TypeError(`failed with ${TOKEN}`), {
                    code: "E_X",
                    request: { headers: init.headers },
                });
                if (kind === "NETWORK_ERROR") throw error;
                return new Promise((_resolve, reject) => {
                    init.signal!.addEventListener("abort", () => reject(error));
                    if (kind === "ABORTED") controller.abort();
                });
            }) as typeof fetch;
            const db = createClient("http://db.test", {
                fetch: failing,
                timeout: kind === "TIMEOUT" ? 5 : undefined,
                onRequest: ({ url, headers }) => {
                    if (url.endsWith("/login")) return;
                    headers.authorization = headers.Authorization;
                    delete headers.Authorization;
                },
            });
            await logIn(db);

            const error = await failure(db.entity("books").list({}, { signal: controller.signal }));
            assert.equal(error.code, kind);
            assert.equal((error.cause as { code?: string }).code, "E_X");
            assert.equal((error.cause as Error).message, "failed with edbs_***");
            assertHidden(error);
        }
    });

    it("decides how to keep a cause from the header of each request", async () => {
        const cause = new TypeError("fetch failed");
        const failing = (async () => {
            throw cause;
        }) as typeof fetch;

        for (const auth of [{ token: "plain" }, { session: "s" }, undefined]) {
            const error = await failure(createClient("http://db.test", { auth, fetch: failing }).users.list());
            assert.equal(error.cause, cause);
        }

        const sent = createClient("http://db.test", { auth: { token: TOKEN }, fetch: failing });
        assert.notEqual((await failure(sent.users.list())).cause, cause);
    });

    it("keeps the newer credentials when a login happens during logout", async () => {
        for (const status of [204, 401]) {
            const slow = held();
            const { db, calls } = client([granted("edbs_old"), slow.reply, granted("edbs_new"), json(USER)]);
            await logIn(db);
            const pending = db.auth.logout();
            await until(() => calls.length === 2);
            await logIn(db);
            const changes = watch(db);

            slow.release(status === 204 ? empty(204) : unauthorized());
            if (status === 204) await pending;
            else await failure(pending);

            assert.deepEqual(changes, []);
            await db.auth.me();
            assert.equal(calls[3].headers.authorization, "Bearer edbs_new");
        }
    });

    it("works when no response header can be read", async () => {
        const bare = (response: Response) => {
            Object.defineProperty(response, "headers", { value: new Headers() });
            return response;
        };
        const { db } = client([bare(granted()), bare(json(USER)), bare(unauthorized())]);

        assert.deepEqual(await logIn(db), USER);
        assert.equal(db.auth.expiresAt!.getTime(), EXPIRES_AT * 1000);
        assert.deepEqual(await db.auth.me(), USER);
        await failure(db.auth.me());
        assert.equal(db.auth.mode, "none");
    });
});

describe("entity routes", () => {
    it("serializes list options to the REST query string", async () => {
        const { db, calls } = client([json([])]);
        await db.entity<Book>("books").list({
            limit: 10,
            offset: 20,
            search: "dune*",
            fields: ["title", "author.name"],
            includes: ["author", "author.job"],
            sort: { year: "desc" },
            filter: {
                year: { gte: 1960, lt: 2000 },
                status: "published",
                tags: { any: ["sf", "classic"] },
                publishedAt: { gte: new Date("2024-01-01T00:00:00Z") },
            },
        });

        const url = calls[0].url;
        assert.equal(calls[0].method, "GET");
        assert.equal(url.pathname, "/api/books");
        assert.equal(url.searchParams.get("limit"), "10");
        assert.equal(url.searchParams.get("offset"), "20");
        assert.equal(url.searchParams.get("search"), "dune*");
        assert.equal(url.searchParams.get("fields"), "title,author.name");
        assert.equal(url.searchParams.get("includes"), "author,author.job");
        assert.equal(url.searchParams.get("sort[year]"), "desc");
        assert.equal(url.searchParams.get("filter[year][gte]"), "1960");
        assert.equal(url.searchParams.get("filter[year][lt]"), "2000");
        assert.equal(url.searchParams.get("filter[status][eq]"), "published");
        assert.equal(url.searchParams.get("filter[tags][any]"), "sf,classic");
        assert.equal(url.searchParams.get("filter[publishedAt][gte]"), "2024-01-01T00:00:00.000Z");
        assert.equal(calls[0].headers["content-type"], undefined, "GET requests have no Content-Type");
    });

    it("rejects invalid arguments with a rejected promise", async () => {
        const { db } = client([]);
        await assert.rejects(db.entity("books").list({ sort: { a: "asc", b: "desc" } }), /use query\(\)/);
        await assert.rejects(db.entity("books").get(""), /document ID is required/);
    });

    it("keeps toQueryString() compatible", () => {
        assert.equal(toQueryString(), "");
        assert.equal(toQueryString({ limit: 1, includes: "all" }), "?limit=1&includes=all");
    });

    it("keeps the punctuation that ElysianDB reads back in paths", async () => {
        const { db, calls } = client([json({ id: "x" }), json({ id: "x" })]);
        await db.entity("my-books_v2.0").get("a:b@c$d&e+f,g;h=i!j~k*l'm(n)o", { fields: ["title"] });
        await db.entity("books").get("..a.b..");
        assert.equal(calls[0].url.pathname, "/api/my-books_v2.0/a:b@c$d&e+f,g;h=i!j~k*l'm(n)o");
        assert.equal(calls[0].url.searchParams.get("fields"), "title");
        assert.equal(calls[1].url.pathname, "/api/books/..a.b..");
    });

    it("rejects . and .., which fetch removes from URLs", async () => {
        const { db, calls } = client([]);
        const books = db.entity("books");
        for (const id of [".", ".."]) {
            await assert.rejects(books.delete(id), /invalid document ID "\.{1,2}": fetch removes/);
            await assert.rejects(books.get(id), TypeError);
            await assert.rejects(books.getOrNull(id), TypeError);
            await assert.rejects(books.update(id, {}), TypeError);
            await assert.rejects(books.exists(id), TypeError);
            assert.throws(() => db.entity(id), /invalid entity name/);
            await assert.rejects(db.kv.delete(id), /invalid key/);
            await assert.rejects(db.kv.get(id), /invalid key/);
            await assert.rejects(db.kv.set(id, "v"), /invalid key/);
            await assert.rejects(db.users.get(id), /invalid username/);
            await assert.rejects(db.users.delete(id), /invalid username/);
            await assert.rejects(db.acl.get("bob", id), /invalid entity name/);
            await assert.rejects(db.hooks.get(id), /invalid hook ID/);
            await assert.rejects(db.hooks.delete("books", id), /invalid hook ID/);
            await assert.rejects(db.entities.create(id, {}), /invalid entity name/);
        }
        assert.equal(calls.length, 0);
    });

    it("rejects empty and non-string path values, which would hit another route", async () => {
        const { db, calls } = client([]);
        await assert.rejects(db.users.get(""), /invalid username "": it must be a non-empty string/);
        await assert.rejects(db.acl.list(""), /invalid username ""/);
        await assert.rejects(db.hooks.update(undefined as unknown as string, {}), /invalid hook ID undefined/);
        await assert.rejects(db.hooks.delete("books", 42 as unknown as string), /invalid hook ID 42/);
        await assert.rejects(db.entity("books").get(""), /a document ID is required \(entity "books"\)/);
        await assert.rejects(db.kv.get(""), /a key is required/);
        assert.throws(() => db.entity(""), /an entity name is required/);
        assert.equal(calls.length, 0);
    });

    it("rejects values that ElysianDB cannot read back from a path", async () => {
        const { db, calls } = client([]);
        const books = db.entity("books");
        for (const value of ["a b", "é", "a%20b", "a/b", "a?b", "a#b", "a\"b", "a\nb", "a<b", "a[b]"]) {
            await assert.rejects(books.get(value), /only reads back path segments made of letters, digits and/);
            await assert.rejects(books.delete(value), /invalid document ID/);
            await assert.rejects(books.create({ id: value }), /invalid document ID/);
            await assert.rejects(books.createMany([{ id: "ok" }, { id: value }]), /invalid document ID/);
            await assert.rejects(db.kv.set(value, "v"), /invalid key/);
            await assert.rejects(db.users.create({ username: value, password: "long-enough" }), /invalid username/);
            await assert.rejects(db.users.changePassword(value, "long-enough"), /invalid username/);
            await assert.rejects(db.hooks.list(value), /invalid entity name/);
            assert.throws(() => db.entity(value), /invalid entity name/);
        }
        assert.equal(calls.length, 0);
    });

    it("rejects entity names with characters other than letters, digits, _, - and .", async () => {
        const { db, calls } = client([json({ transaction_id: "tx1" })]);
        for (const name of ["books:id", "books*", "*", ":", "b@oks", "b+oks", "b$", ".hidden", "a,b", "a;b", "a=b", "(a)", "a!", "a~", "a'b"]) {
            assert.throws(() => db.entity(name), /invalid entity name .*: use letters, digits, "_", "-" and "\."/, name);
            await assert.rejects(db.entities.create(name, {}), /invalid entity name/);
            await assert.rejects(db.hooks.list(name), /invalid entity name/);
            await assert.rejects(db.hooks.delete(name, "h1"), /invalid entity name/);
            await assert.rejects(db.acl.get("bob", name), /invalid entity name/);
            await assert.rejects(db.acl.reset("bob", name), /invalid entity name/);
        }
        const tx = await db.beginTransaction();
        await assert.rejects(tx.create("books:id", {}), /invalid entity name "books:id"/);
        await assert.rejects(tx.update("books*", "1", {}), /invalid entity name "books\*"/);
        assert.equal(calls.length, 1);

        for (const name of ["books", "Books_2", "user-profiles", "v2.books", "_private", "-x", "a..b"]) {
            assert.equal(db.entity(name).name, name);
        }
    });

    it("rejects entity names that are routes of ElysianDB", async () => {
        const { db, calls } = client([json({ transaction_id: "tx1" })]);
        for (const name of ["query", "export", "import", "backup", "restore", "tx", "entity", "hook", "acl", "security"]) {
            assert.throws(() => db.entity(name), new RegExp(`invalid entity name "${name}": /api/${name} is a route`));
            await assert.rejects(db.entities.create(name, {}), /is a route of ElysianDB/);
        }
        const tx = await db.beginTransaction();
        await assert.rejects(tx.create("query", {}), /invalid entity name "query"/);
        await assert.rejects(tx.delete("export", "1"), /invalid entity name "export"/);
        assert.equal(calls.length, 1);

        assert.equal(db.entity("queries").name, "queries");
        assert.equal(db.entity("Query").name, "Query");
    });

    it("rejects the IDs count and schema where ElysianDB routes them elsewhere", async () => {
        const { db, calls } = client([json({ exists: true }), empty(200), json([{ id: "count" }])]);
        const books = db.entity("books");
        for (const id of ["count", "schema"]) {
            await assert.rejects(books.get(id), new RegExp(`invalid document ID "${id}": /api/<entity>/${id} is a route`));
            await assert.rejects(books.getOrNull(id), TypeError);
            await assert.rejects(books.update(id, {}), TypeError);
            await assert.rejects(books.create({ id }), TypeError);
            await assert.rejects(books.createMany([{ id }]), TypeError);
        }
        assert.equal(calls.length, 0);

        assert.equal(await books.exists("count"), true);
        await books.delete("schema");
        await books.updateMany([{ id: "count" }]);
        assert.deepEqual(
            calls.map((c) => `${c.method} ${c.url.pathname}`),
            ["GET /api/books/count/exists", "DELETE /api/books/schema", "PUT /api/books"],
        );
    });

    it("validates limit and offset", async () => {
        const { db, calls } = client([]);
        const books = db.entity("books");
        for (const limit of [0, -1, 1.5, NaN, Infinity, "10" as unknown as number]) {
            await assert.rejects(books.list({ limit }), /limit must be a positive integer/);
            await assert.rejects(books.query({ limit }), /limit must be a positive integer/);
        }
        for (const offset of [-1, 0.5, NaN]) {
            await assert.rejects(books.list({ offset }), /offset must be a non-negative integer/);
            await assert.rejects(db.query({ entity: "books", offset }), /offset must be a non-negative integer/);
        }
        assert.equal(calls.length, 0);
        assert.equal(toQueryString({ limit: 1, offset: 0 }), "?limit=1&offset=0");
    });

    it("sends JSON bodies for writes", async () => {
        const { db, calls } = client([
            json({ id: "1", title: "Dune", year: 1965 }),
            json([{ id: "2" }, { id: "3" }]),
            json({ id: "1", title: "Dune", year: 1966 }),
            json([{ id: "1" }]),
            empty(204),
            empty(204),
        ]);
        const books = db.entity<Book>("books");

        assert.equal((await books.create({ title: "Dune", year: 1965 })).id, "1");
        assert.equal((await books.createMany([{ title: "A", year: 1 }, { title: "B", year: 2 }])).length, 2);
        await books.update("1", { year: 1966, tags: null });
        await books.updateMany([{ id: "1", year: 1 }]);
        await books.delete("1");
        await books.deleteAll();

        assert.deepEqual(
            calls.map((c) => `${c.method} ${c.url.pathname}`),
            ["POST /api/books", "POST /api/books", "PUT /api/books/1", "PUT /api/books", "DELETE /api/books/1", "DELETE /api/books"],
        );
        assert.equal(calls[0].headers["content-type"], "application/json");
        assert.deepEqual(JSON.parse(calls[2].body!), { year: 1966, tags: null });
    });

    it("skips empty batch writes", async () => {
        const { db, calls } = client([]);
        assert.deepEqual(await db.entity("books").createMany([]), []);
        assert.deepEqual(await db.entity("books").updateMany([]), []);
        assert.equal(calls.length, 0);
    });

    it("counts with /count, or with countOnly when there are filters", async () => {
        const { db, calls } = client([json({ count: 3 }), json({ count: 1 })]);
        const books = db.entity("books");
        assert.equal(await books.count(), 3);
        assert.equal(await books.count({ filter: { year: { gt: 2000 } } }), 1);
        assert.equal(calls[0].url.pathname, "/api/books/count");
        assert.equal(calls[1].url.pathname, "/api/books");
        assert.equal(calls[1].url.searchParams.get("countOnly"), "true");
    });

    it("answers exists(), first() and getOrNull()", async () => {
        const { db } = client([
            json({ exists: true }),
            json([{ id: "1" }]),
            json([]),
            json({ error: "entity not found" }, 404),
        ]);
        const books = db.entity("books");
        assert.equal(await books.exists("1"), true);
        assert.deepEqual(await books.first({ filter: { title: "Dune" } }), { id: "1" });
        assert.equal(await books.first(), null);
        assert.equal(await books.getOrNull("missing"), null);
    });

    it("iterates page by page until a short page, checked with count()", async () => {
        const { db, calls } = client([json([{ id: "1" }, { id: "2" }]), json([{ id: "3" }]), json({ count: 3 })]);
        const ids: string[] = [];
        for await (const book of db.entity("books").iterate({ pageSize: 2, sort: { id: "asc" } })) ids.push(book.id);

        assert.deepEqual(ids, ["1", "2", "3"]);
        assert.deepEqual(
            calls.map((c) => `${c.url.pathname}?${c.url.searchParams}`),
            [
                "/api/books?limit=2&offset=0&sort%5Bid%5D=asc",
                "/api/books?limit=2&offset=2&sort%5Bid%5D=asc",
                "/api/books/count?",
            ],
        );
    });

    it("keeps iterating when ACLs make a page short before the end", async () => {
        const { db, calls } = client([json([]), json({ count: 2 }), json([{ id: "d4" }, { id: "d5" }])]);
        const all = await db.entity("notes").listAll({ pageSize: 2, filter: { n: { gte: 0 } }, search: "x" });

        assert.deepEqual(all.map((note) => note.id), ["d4", "d5"]);
        assert.equal(calls[1].url.pathname, "/api/notes");
        assert.equal(calls[1].url.searchParams.get("countOnly"), "true");
        assert.equal(calls[1].url.searchParams.get("filter[n][gte]"), "0");
        assert.equal(calls[1].url.searchParams.get("search"), "x");
        assert.equal(calls[1].url.searchParams.get("limit"), null);
        assert.equal(calls[2].url.searchParams.get("offset"), "2");
        assert.equal(calls[2].url.searchParams.get("limit"), null, "the rest is fetched in one request");
    });

    it("stops on an empty first page when there is nothing to read", async () => {
        const { db, calls } = client([json([]), json({ count: 0 })]);
        assert.deepEqual(await db.entity("books").listAll(), []);
        assert.equal(calls.length, 2);
    });

    it("manages schemas and migrations", async () => {
        const { db, calls } = client([
            json({ id: "books", fields: {}, _manual: true }),
            json({ id: "books", fields: {} }),
            json({ message: "ok" }),
        ]);
        const books = db.entity("books");
        await books.setSchema({ title: { type: "string", required: true } });
        await books.getSchema();
        await books.migrate([{ set: [{ "profile.city": "Paris" }] }]);

        assert.deepEqual(JSON.parse(calls[0].body!), { fields: { title: { type: "string", required: true } } });
        assert.equal(calls[0].url.pathname, "/api/books/schema");
        assert.equal(calls[2].url.pathname, "/api/books/migrate");
        assert.deepEqual(JSON.parse(calls[2].body!), [{ set: [{ "profile.city": "Paris" }] }]);
    });
});

describe("Query API", () => {
    it("builds the payload of POST /api/query", async () => {
        const { db, calls } = client([json([]), json({ count: 4 })]);
        await db.query({
            entity: "books",
            filter: or({ title: { eq: "*dune*" } }, and({ year: { gte: 1960 } }, { tags: { contains: "sf" } })),
            sort: { year: "desc", title: "asc" },
            fields: ["title", "year"],
            limit: 5,
            offset: 10,
        });
        assert.equal(await db.entity("books").queryCount({ status: "published" }), 4);

        assert.deepEqual(JSON.parse(calls[0].body!), {
            entity: "books",
            filters: {
                or: [
                    { title: { eq: "*dune*" } },
                    { and: [{ year: { gte: 1960 } }, { tags: { contains: "sf" } }] },
                ],
            },
            sorts: { year: "desc", title: "asc" },
            limit: 5,
            offset: 10,
            fields: "title,year",
        });
        assert.deepEqual(JSON.parse(calls[1].body!), {
            entity: "books",
            filters: { status: { eq: "published" } },
            countOnly: true,
        });
    });

    it("wraps nodes that mix and / or with field conditions", () => {
        assert.deepEqual(toQueryFilter({ status: "published", or: [{ a: 1 }, { b: true }] }), {
            and: [{ status: { eq: "published" } }, { or: [{ a: { eq: 1 } }, { b: { eq: true } }] }],
        });
        assert.deepEqual(toQueryFilter({ tags: { all: ["a", "b"] } }), { tags: { all: "a,b" } });
    });
});

describe("errors", () => {
    it("throws an ElysianDBError with the message of the server", async () => {
        const { db } = client([json({ error: "entity not found" }, 404, { "X-Request-Id": "req-1" })]);
        await assert.rejects(db.entity("books").get("nope"), (error: unknown) => {
            assert.ok(error instanceof ElysianDBError);
            assert.equal(error.code, "HTTP_ERROR");
            assert.equal(error.status, 404);
            assert.equal(error.isNotFound, true);
            assert.equal(error.requestId, "req-1");
            assert.equal(error.message, "GET /api/books/nope failed with status 404: entity not found");
            assert.deepEqual(error.data, { error: "entity not found" });
            return true;
        });
    });

    it("exposes validation errors", async () => {
        const { db } = client([json([[], [{ Field: "title", Message: "required field missing" }]], 400)]);
        await assert.rejects(db.entity("books").createMany([{ title: "a" }, {}] as never), (error: ElysianDBError) => {
            assert.equal(error.isValidationError, true);
            assert.deepEqual(error.validationErrors, [{ field: "title", message: "required field missing", index: 1 }]);
            assert.match(error.message, /validation failed: title: required field missing/);
            return true;
        });
    });

    it("handles plain text and empty error bodies", async () => {
        const { db } = client([text("Invalid JSON", 400), empty(401)]);
        await assert.rejects(db.entity("b").create({}), /failed with status 400: Invalid JSON/);
        await assert.rejects(db.entity("b").list(), (error: ElysianDBError) => {
            assert.equal(error.isUnauthorized, true);
            assert.match(error.message, /authentication required/);
            return true;
        });
    });

    it("reports network errors, timeouts and aborts", async () => {
        const failing = createClient("http://db.test", {
            fetch: (async () => {
                throw new TypeError("fetch failed");
            }) as typeof fetch,
        });
        await assert.rejects(failing.entity("b").list(), (error: ElysianDBError) => error.code === "NETWORK_ERROR" && error.status === 0);

        const hanging = (async (_input: unknown, init: RequestInit) =>
            new Promise((_resolve, reject) => {
                if (init.signal!.aborted) reject(new Error("aborted"));
                init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
            })) as unknown as typeof fetch;

        const slow = createClient("http://db.test", { fetch: hanging, timeout: 20 });
        await assert.rejects(slow.entity("b").list(), (error: ElysianDBError) => error.code === "TIMEOUT" && error.isAbort);

        const controller = new AbortController();
        const pending = createClient("http://db.test", { fetch: hanging }).entity("b").list({}, { signal: controller.signal });
        controller.abort();
        await assert.rejects(pending, (error: ElysianDBError) => error.code === "ABORTED");
    });
});

describe("redirects", () => {
    it("never follows redirects, which would replay the request elsewhere", async () => {
        const { fetch, calls } = mockFetch(empty(308, { Location: "/api/books" }));
        let redirect: RequestRedirect | undefined;
        const db = createClient("http://db.test", {
            fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
                redirect = init?.redirect;
                return fetch(input, init);
            }) as typeof fetch,
            retries: 3,
            retryDelay: 1,
            auth: { token: "secret" },
        });

        await assert.rejects(db.request("DELETE", "/api/books/"), (error: ElysianDBError) => {
            assert.equal(error.code, "HTTP_ERROR");
            assert.equal(error.status, 308);
            assert.equal(
                error.message,
                "DELETE /api/books/ was redirected (308) to /api/books: the client does not follow redirects, check the URL of the server",
            );
            return true;
        });
        assert.equal(redirect, "manual");
        assert.equal(calls.length, 1, "a redirect is never retried");
    });

    it("reports the opaque redirects of browsers", async () => {
        const opaque = empty(200);
        Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
        Object.defineProperty(opaque, "status", { value: 0 });
        Object.defineProperty(opaque, "ok", { value: false });
        const { db } = client([opaque]);
        await assert.rejects(db.entity("books").list(), (error: ElysianDBError) => {
            assert.equal(error.status, 0);
            assert.match(error.message, /^GET \/api\/books was redirected: the client does not follow redirects/);
            return true;
        });
    });
});

describe("retries", () => {
    it("retries idempotent requests on 503 and network errors", async () => {
        let attempts = 0;
        const { fetch } = mockFetch(
            () => {
                attempts++;
                throw new TypeError("socket hang up");
            },
            () => {
                attempts++;
                return json({ error: "unavailable" }, 503);
            },
            () => {
                attempts++;
                return json([{ id: "1" }]);
            },
        );
        const db = createClient("http://db.test", { fetch, retries: 2, retryDelay: 1 });
        assert.deepEqual(await db.entity("b").list(), [{ id: "1" }]);
        assert.equal(attempts, 3);
    });

    it("honors Retry-After", async () => {
        const { fetch, calls } = mockFetch(json({}, 429, { "Retry-After": "0" }), json({ count: 2 }));
        const db = createClient("http://db.test", { fetch, retries: 1, retryDelay: 10_000 });
        assert.equal(await db.entity("b").count(), 2);
        assert.equal(calls.length, 2);
    });

    it("never retries POST requests that write", async () => {
        const { fetch, calls } = mockFetch(json({}, 503), json({ id: "1" }));
        const db = createClient("http://db.test", { fetch, retries: 3, retryDelay: 1 });
        await assert.rejects(db.entity("b").create({}), (error: ElysianDBError) => error.status === 503);
        assert.equal(calls.length, 1);
    });

    it("retries the Query API when the server is busy", async () => {
        const busy = () => json({ error: "server busy" }, 503, { "Retry-After": "0" });
        const { fetch, calls } = mockFetch(busy(), json([{ id: "1" }]), busy(), json({ count: 4 }), busy(), json([]));
        const db = createClient("http://db.test", { fetch, retries: 1, retryDelay: 10_000 });

        assert.deepEqual(await db.entity("b").query({ filter: { year: { gt: 1 } } }), [{ id: "1" }]);
        assert.equal(await db.entity("b").queryCount(), 4);
        assert.deepEqual(await db.query({ entity: "b" }), []);
        assert.equal(calls.length, 6);
        assert.ok(calls.every((call) => call.method === "POST" && call.url.pathname === "/api/query"));
    });

    it("does not retry the Query API by default", async () => {
        const { fetch, calls } = mockFetch(json({ error: "server busy" }, 503, { "Retry-After": "1" }));
        const db = createClient("http://db.test", { fetch });
        await assert.rejects(db.entity("b").query(), (error: ElysianDBError) => {
            assert.equal(error.isUnavailable, true);
            assert.equal(error.retryAfter, 1);
            assert.match(error.message, /failed with status 503: server busy/);
            return true;
        });
        assert.equal(calls.length, 1);
    });

    it("reports a full disk without retrying", async () => {
        const { fetch, calls } = mockFetch(json({ error: "disk full" }, 507, { "Retry-After": "30" }));
        const db = createClient("http://db.test", { fetch, retries: 3, retryDelay: 1 });
        await assert.rejects(db.kv.set("k", "v"), (error: ElysianDBError) => {
            assert.equal(error.isStorageFull, true);
            assert.equal(error.retryAfter, 30);
            assert.match(error.message, /PUT \/kv\/k failed with status 507: disk full/);
            return true;
        });
        assert.equal(calls.length, 1);
    });

    it("explains a 507 without a body", async () => {
        const { fetch } = mockFetch(new Response(null, { status: 507 }));
        const db = createClient("http://db.test", { fetch });
        await assert.rejects(db.kv.set("k", "v"), /failed with status 507: insufficient storage, ElysianDB cannot store more data/);
    });

    it("explains a 413 and a 431 without a body", async () => {
        const { fetch } = mockFetch(new Response(null, { status: 413 }), new Response(null, { status: 431 }));
        const db = createClient("http://db.test", { fetch });
        await assert.rejects(db.entity("books").create({}), /failed with status 413: request body too large/);
        await assert.rejects(db.entity("books").list(), /failed with status 431: request headers too large/);
    });
});

describe("request hooks", () => {
    it("lets onRequest change headers and reports responses", async () => {
        const statuses: number[] = [];
        const { fetch, calls } = mockFetch(json([]));
        const db = createClient("http://db.test", {
            fetch,
            headers: { "X-App": "demo" },
            onRequest: (context) => {
                context.headers["X-Trace"] = "42";
            },
            onResponse: (context) => {
                statuses.push(context.status);
            },
        });

        await db.entity("b").list({}, { requestId: "my-request" });
        assert.equal(calls[0].headers["x-app"], "demo");
        assert.equal(calls[0].headers["x-trace"], "42");
        assert.equal(calls[0].headers["x-request-id"], "my-request");
        assert.deepEqual(statuses, [200]);
    });

    it("returns headers with send()", async () => {
        const { db } = client([json([], 200, { "X-Elysian-Cache": "HIT" })]);
        const response = await db.send("GET", "/api/books");
        assert.equal(response.headers.get("X-Elysian-Cache"), "HIT");
    });
});

describe("transactions", () => {
    it("commits and returns the result of the callback", async () => {
        const { db, calls } = client([json({ transaction_id: "tx1" }), empty(200), empty(200), empty(200), empty(200)]);
        const result = await db.transaction(async (tx) => {
            const author = await tx.create("authors", { name: "Frank" });
            await tx.entity<Book>("books").create({ title: "Dune", year: 1965 });
            await tx.update("books", "b1", { year: 1966 });
            assert.ok(author.id, "an ID is generated for created documents");
            return author.id;
        });

        assert.equal(typeof result, "string");
        assert.deepEqual(
            calls.map((c) => `${c.method} ${c.url.pathname}`),
            [
                "POST /api/tx/begin",
                "POST /api/tx/tx1/entity/authors",
                "POST /api/tx/tx1/entity/books",
                "PUT /api/tx/tx1/entity/books/b1",
                "POST /api/tx/tx1/commit",
            ],
        );
        assert.equal(JSON.parse(calls[1].body!).id, result);
    });

    it("rolls back and rethrows the error of the callback", async () => {
        const { db, calls } = client([json({ transaction_id: "tx2" }), json({ error: "boom" }, 500)]);
        const failure = new Error("business rule");
        await assert.rejects(
            db.transaction(async () => {
                throw failure;
            }),
            (error) => error === failure,
        );
        assert.equal(calls[1].url.pathname, "/api/tx/tx2/rollback");
    });

    it("never retries the operations of a transaction", async () => {
        const { fetch, calls } = mockFetch(
            json({ transaction_id: "tx4" }),
            json({}, 503),
            json({}, 503),
            new Response(null, { status: 200 }),
        );
        const db = createClient("http://db.test", { fetch, retries: 3, retryDelay: 1 });
        const tx = await db.beginTransaction();
        await assert.rejects(tx.update("books", "b1", { year: 1 }), (error: ElysianDBError) => error.status === 503);
        await assert.rejects(tx.delete("books", "b1"), (error: ElysianDBError) => error.status === 503);
        assert.deepEqual(
            calls.map((c) => `${c.method} ${c.url.pathname}`),
            ["POST /api/tx/begin", "PUT /api/tx/tx4/entity/books/b1", "DELETE /api/tx/tx4/entity/books/b1"],
        );
    });

    it("rolls back when a commit gets no answer, so that the transaction is not left open", async () => {
        let attempt = 0;
        const { fetch, calls } = mockFetch(
            json({ transaction_id: "tx5" }),
            () => {
                attempt++;
                throw new TypeError("socket hang up");
            },
            empty(200),
        );
        const db = createClient("http://db.test", { fetch, retries: 3, retryDelay: 1 });
        const tx = await db.beginTransaction();
        await assert.rejects(tx.commit({ requestId: "r1" }), (error: ElysianDBError) => error.code === "NETWORK_ERROR");
        assert.equal(attempt, 1, "a commit is never retried");
        assert.equal(tx.state, "committed");
        await until(() => calls.length === 3);
        assert.equal(calls[2].url.pathname, "/api/tx/tx5/rollback");
        assert.equal(calls[2].headers["x-request-id"], "r1");
    });

    it("keeps the error of a commit when the rollback fails too", async () => {
        const { fetch, calls } = mockFetch(
            json({ transaction_id: "tx6" }),
            () => {
                throw new TypeError("connection refused");
            },
            () => {
                throw new TypeError("connection refused");
            },
        );
        const db = createClient("http://db.test", { fetch });
        const tx = await db.beginTransaction();
        await assert.rejects(tx.commit(), /POST \/api\/tx\/tx6\/commit could not reach ElysianDB/);
        await until(() => calls.length === 3);
    });

    it("does not roll back a commit that ElysianDB rejected", async () => {
        const { db, calls } = client([json({ transaction_id: "tx7" }), json({ error: "validation error" }, 400)]);
        const tx = await db.beginTransaction();
        await assert.rejects(tx.commit(), /failed with status 400: validation error/);
        assert.equal(calls.length, 2);
    });

    it("rolls back a commit that timed out or was aborted", async () => {
        const hangingCommit = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
            const path = new URL(String(input)).pathname;
            if (path === "/api/tx/begin") return json({ transaction_id: "tx8" });
            if (path.endsWith("/rollback")) return empty(200);
            return new Promise((_resolve, reject) => {
                if (init.signal!.aborted) reject(new Error("aborted"));
                init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
            });
        }) as typeof fetch;
        const paths: string[] = [];
        const db = createClient("http://db.test", {
            fetch: hangingCommit,
            onResponse: ({ url }) => {
                paths.push(new URL(url).pathname);
            },
        });

        const tx = await db.beginTransaction();
        await assert.rejects(tx.commit({ timeout: 10 }), (error: ElysianDBError) => error.code === "TIMEOUT");
        await until(() => paths.length === 2);
        assert.deepEqual(paths, ["/api/tx/begin", "/api/tx/tx8/rollback"]);

        const controller = new AbortController();
        const other = await db.beginTransaction();
        const commit = other.commit({ signal: controller.signal });
        controller.abort();
        await assert.rejects(commit, (error: ElysianDBError) => error.code === "ABORTED");
        await until(() => paths.length === 4);
        assert.deepEqual(paths.slice(2), ["/api/tx/begin", "/api/tx/tx8/rollback"], "the rollback ignores the aborted signal");
    });

    it("does not wait for the rollback of a commit that got no answer", async () => {
        let rolledBack = false;
        const slow = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
            const path = new URL(String(input)).pathname;
            if (path === "/api/tx/begin") return json({ transaction_id: "tx11" });
            if (path.endsWith("/rollback")) {
                await new Promise((resolve) => setTimeout(resolve, 300));
                rolledBack = true;
                return empty(200);
            }
            return new Promise((_resolve, reject) => {
                if (init.signal!.aborted) reject(new Error("aborted"));
                init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
            });
        }) as typeof fetch;
        const db = createClient("http://db.test", { fetch: slow });
        const tx = await db.beginTransaction();

        const controller = new AbortController();
        const commit = tx.commit({ signal: controller.signal });
        setTimeout(() => controller.abort(), 5);
        await assert.rejects(commit, (error: ElysianDBError) => error.code === "ABORTED");
        assert.equal(rolledBack, false, "commit() rejects without waiting for the rollback");
        await until(() => rolledBack);
    });

    it("rejects IDs that could not be read back", async () => {
        const { db, calls } = client([json({ transaction_id: "tx9" })]);
        const tx = await db.beginTransaction();
        await assert.rejects(tx.create("books", { id: "count" }), /invalid document ID "count"/);
        await assert.rejects(tx.create("books", { id: "a b" }), /invalid document ID "a b"/);
        await assert.rejects(tx.update("books", ".", {}), /invalid document ID "\."/);
        assert.equal(calls.length, 1);
    });

    it("generates UUID v7 IDs from the time and random bytes", async () => {
        const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
        const now = Date.now;
        const filled: number[] = [];
        Object.defineProperty(globalThis, "crypto", {
            value: {
                getRandomValues: (bytes: Uint8Array) => {
                    filled.push(bytes.length);
                    return bytes.fill(0xff);
                },
            },
            configurable: true,
        });
        Date.now = () => 0x018f3c2a1b0e;
        try {
            const { db } = client([json({ transaction_id: "tx10" }), empty(200)]);
            const tx = await db.beginTransaction();
            const document = await tx.create("books", {});
            assert.deepEqual(filled, [16]);
            assert.equal(document.id, "018f3c2a-1b0e-7fff-bfff-ffffffffffff", "48-bit time, version 7, RFC 9562 variant");
        } finally {
            Date.now = now;
            Object.defineProperty(globalThis, "crypto", original!);
        }
    });

    it("generates distinct UUID v7 IDs that start with the creation time", async () => {
        const { db } = client([json({ transaction_id: "tx11" }), empty(200), empty(200), empty(200)]);
        const tx = await db.beginTransaction();
        const before = Date.now();
        const ids = [(await tx.create("books", {})).id, (await tx.create("books", {})).id, (await tx.create("books", {})).id];
        const after = Date.now();

        assert.equal(new Set(ids).size, 3);
        for (const id of ids) {
            assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
            const time = parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
            assert.ok(time >= before && time <= after, `${time} is between ${before} and ${after}`);
        }
    });

    it("keeps the IDs passed to tx.create()", async () => {
        const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
        Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
        try {
            const { db, calls } = client([json({ transaction_id: "tx12" }), empty(200)]);
            const tx = await db.beginTransaction();
            assert.equal((await tx.create("books", { id: "mine" })).id, "mine");
            await assert.rejects(tx.create("books", {}), /crypto\.getRandomValues\(\) is needed/);
            assert.equal(calls.length, 2);
        } finally {
            Object.defineProperty(globalThis, "crypto", original!);
        }
    });

    it("refuses operations once the transaction is finished", async () => {
        const { db } = client([json({ transaction_id: "tx3" }), empty(200)]);
        const tx = await db.beginTransaction();
        await tx.commit();
        assert.equal(tx.state, "committed");
        await assert.rejects(tx.create("books", {}), /already committed/);
        await tx.rollback();
    });
});

describe("key-value store", () => {
    it("reads, writes and deletes keys", async () => {
        const { db, calls } = client([
            json({ key: "user:1", value: "{\"name\":\"Ada\"}" }),
            json({ key: "nope", value: null }, 404),
            empty(204),
            empty(204),
            json([{ key: "a", value: "1" }, { key: "b", value: null }]),
            empty(204),
        ]);

        assert.deepEqual(await db.kv.getJSON("user:1"), { name: "Ada" });
        assert.equal(await db.kv.get("nope"), null);
        await db.kv.set("greeting", "hello", { ttl: 60 });
        await db.kv.set("config", { dark: true });
        assert.deepEqual(await db.kv.mget(["a", "b"]), { a: "1", b: null });
        await db.kv.delete("cache:*");

        assert.equal(calls[0].url.pathname, "/kv/user:1");
        assert.equal(calls[2].method, "PUT");
        assert.equal(calls[2].url.searchParams.get("ttl"), "60");
        assert.equal(calls[2].body, "hello");
        assert.equal(calls[3].body, "{\"dark\":true}");
        assert.equal(calls[4].url.searchParams.get("keys"), "a,b");
        assert.equal(calls[5].url.pathname, "/kv/cache:*");
    });

    it("rejects patterns in get()", async () => {
        const { db } = client([]);
        await assert.rejects(db.kv.get("user:*"), /use mget\(\)/);
    });

    it("rejects wildcards in set(), which could not be read back with get()", async () => {
        const { db, calls } = client([]);
        await assert.rejects(db.kv.set("cache:*", "v"), /set\(\) writes one key/);
        await assert.rejects(db.kv.set("*", "v"), /set\(\) writes one key/);
        assert.equal(calls.length, 0);
    });

    it("rejects the key mget, which is the route of mget()", async () => {
        const { db, calls } = client([empty(204)]);
        await assert.rejects(db.kv.get("mget"), /invalid key "mget"/);
        await assert.rejects(db.kv.set("mget", "v"), /invalid key "mget"/);
        await db.kv.delete("mget");
        assert.equal(calls.length, 1);
    });

    it("returns every key of mget(), __proto__ included", async () => {
        const { db } = client([json([{ key: "__proto__", value: "p" }, { key: "constructor", value: null }])]);
        const values = await db.kv.mget(["__proto__", "constructor", "toString"]);
        assert.deepEqual(Object.keys(values), ["__proto__", "constructor"]);
        assert.equal(values["__proto__"], "p");
        assert.equal(values.constructor, null);
        assert.equal(Object.getPrototypeOf(values), Object.prototype, "a plain object, as before");
        assert.equal(Object.prototype.hasOwnProperty.call(values, "toString"), false);
        assert.equal(JSON.stringify(values), '{"__proto__":"p","constructor":null}');
    });
});

describe("admin", () => {
    it("parses stats as numbers", async () => {
        const { db } = client([json({ keys_count: "12", hits: "3", version: "0.4.0" })]);
        assert.deepEqual(await db.admin.stats(), { keys_count: 12, hits: 3, version: "0.4.0" });
    });

    it("downloads backups with their file name", async () => {
        const { db } = client([
            new Response(new Uint8Array([31, 139, 8]), {
                status: 200,
                headers: {
                    "Content-Type": "application/gzip",
                    "Content-Disposition": "attachment; filename=\"elysiandb-backup-20261101T091400Z.tar.gz\"",
                },
            }),
        ]);
        const backup = await db.admin.backup();
        assert.equal(backup.filename, "elysiandb-backup-20261101T091400Z.tar.gz");
        assert.deepEqual([...backup.data], [31, 139, 8]);
    });

    it("only keeps plain .tar.gz backup file names", async () => {
        const names: Array<[string | null, string]> = [
            ['attachment; filename="../../.ssh/authorized_keys"', "elysiandb-backup.tar.gz"],
            ['attachment; filename="/etc/cron.d/x.tar.gz"', "x.tar.gz"],
            ['attachment; filename="..\\..\\backup.tar.gz"', "backup.tar.gz"],
            ['attachment; filename=".."', "elysiandb-backup.tar.gz"],
            ['attachment; filename=".hidden.tar.gz"', "elysiandb-backup.tar.gz"],
            ['attachment; filename="package.json"', "elysiandb-backup.tar.gz"],
            ['attachment; filename="a b.tar.gz"', "elysiandb-backup.tar.gz"],
            ["attachment; filename*=UTF-8''x.tar.gz", "elysiandb-backup.tar.gz"],
            ["attachment; filename=elysiandb-backup-1.tar.gz", "elysiandb-backup-1.tar.gz"],
            [null, "elysiandb-backup.tar.gz"],
        ];
        for (const [disposition, expected] of names) {
            const headers: Record<string, string> = disposition ? { "Content-Disposition": disposition } : {};
            const { db } = client([new Response(new Uint8Array([31, 139]), { status: 200, headers })]);
            assert.equal((await db.admin.backup()).filename, expected, String(disposition));
        }
    });

    it("decodes entity schemas", async () => {
        const { db } = client([json({ entities: ["{\"id\":\"books\",\"fields\":{}}"] }), json({ entities: null })]);
        assert.deepEqual(await db.entities.schemas(), [{ id: "books", fields: {} }]);
        assert.deepEqual(await db.entities.list(), []);
    });

    it("merges ACL permissions on update()", async () => {
        const { db, calls } = client([
            json({ id: "x", username: "bob", entity: "books", permissions: { read: false, create: true } }),
            json({ status: "ACL updated successfully" }),
        ]);
        const acl = await db.acl.update("bob", "books", { read: true });
        assert.deepEqual(acl.permissions, { read: true, create: true });
        assert.deepEqual(JSON.parse(calls[1].body!), { permissions: { read: true, create: true } });
    });

    it("fills hook defaults", async () => {
        const { db, calls } = client([json({ id: "h1" })]);
        await db.hooks.create("books", { name: "n", event: "post_read", script: "function postRead(ctx) {}" });
        assert.deepEqual(JSON.parse(calls[0].body!), {
            language: "javascript",
            priority: 0,
            enabled: true,
            bypass_acl: false,
            name: "n",
            event: "post_read",
            script: "function postRead(ctx) {}",
        });
    });

    it("reads monitoring logs", async () => {
        const { db, calls } = client([
            json({ entries: [], has_more: false }),
            text("{\"seq\":2,\"msg\":\"b\"}\n{\"seq\":1,\"msg\":\"a\"}\n"),
        ]);
        await db.monitoring.logs({ level: "warn", requestId: "r1", since: new Date(1000), limit: 50 });
        const entries = await db.monitoring.exportLogs();

        const params = calls[0].url.searchParams;
        assert.equal(params.get("level"), "warn");
        assert.equal(params.get("request_id"), "r1");
        assert.equal(params.get("since"), "1000");
        assert.equal(params.get("limit"), "50");
        assert.deepEqual(entries.map((e) => e.seq), [2, 1]);
    });
});

function mockFetchRaw(reply: Response): typeof fetch {
    return (async () => reply) as typeof fetch;
}

async function serve(
    reply: (res: ServerResponse) => void,
    run: (url: string, requests: () => number) => Promise<void>,
): Promise<void> {
    let count = 0;
    const server = createServer((req, res) => {
        count++;
        req.resume();
        req.on("end", () => reply(res));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, () => count);
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
}

async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
}

function cut(body: string, headers: Record<string, string> = {}) {
    return (res: ServerResponse) => {
        res.writeHead(200, { "Content-Type": "application/json", ...headers });
        res.write(body, () => res.socket!.end());
    };
}

function chunked(body: string) {
    return (res: ServerResponse) => {
        res.writeHead(200, { "Content-Type": "application/json", "X-Request-Id": "req-9" });
        res.write(body);
        res.end();
    };
}

async function failure(pending: Promise<unknown>): Promise<ElysianDBError> {
    try {
        await pending;
    } catch (error) {
        assert.ok(error instanceof ElysianDBError, String(error));
        return error;
    }
    assert.fail("the call should have failed");
}

const INVALID_EXPORT =
    "GET /api/export received a truncated or invalid response: the body is not a complete JSON export";

describe("truncated responses", () => {
    const retrying = { retries: 2, retryDelay: 1 };

    it("rejects an export whose JSON is incomplete, without retrying", async () => {
        await serve(chunked('{"books":[{"title":"Sec'), async (url, requests) => {
            const error = await failure(createClient(url, retrying).admin.export());
            assert.equal(error.code, "NETWORK_ERROR");
            assert.equal(error.status, 0);
            assert.equal(error.method, "GET");
            assert.equal(error.url, `${url}/api/export`);
            assert.equal(error.requestId, "req-9");
            assert.equal(error.data, undefined);
            assert.equal(error.cause, undefined);
            assert.equal(error.message, INVALID_EXPORT);
            assert.doesNotMatch(inspect(error, { depth: 10 }), /"title"|\bSec\b/);
            assert.equal(requests(), 1);
        });
    });

    for (const [label, body] of [
        ["in the middle of the JSON", '{"books":[{"title":"Sec'],
        ["after a complete JSON, before the last chunk", '{"books":[]}'],
    ]) {
        it(`reports and retries an export cut ${label}`, async () => {
            await serve(cut(body, { "X-Request-Id": "req-7" }), async (url, requests) => {
                const error = await failure(createClient(url, retrying).admin.export());
                assert.equal(error.code, "NETWORK_ERROR");
                assert.equal(error.status, 0);
                assert.equal(error.requestId, "req-7");
                assert.equal(error.data, undefined);
                assert.ok(error.message.startsWith(`GET /api/export received only part of the response from ${url}: `));
                assert.doesNotMatch(inspect(error, { depth: 10 }), /books/);
                assert.equal(requests(), 3);
            });
        });
    }

    it("rejects exports that are not a JSON object", async () => {
        for (const body of ["", "null", "[]", "12", '"text"', "plain text"]) {
            const { db, calls } = client([text(body)], retrying);
            const error = await failure(db.admin.export());
            assert.equal(error.message, INVALID_EXPORT, body);
            assert.equal(error.requestId, undefined);
            assert.equal(calls.length, 1);
        }
    });

    it("returns empty and complete exports unchanged", async () => {
        const dump = { books: [{ id: "1", tags: ["a"], nested: { n: null } }], authors: [] };
        const { db } = client([json({}), json(dump)]);
        assert.deepEqual(await db.admin.export(), {});
        assert.deepEqual(await db.admin.export(), dump);
    });

    it("returns the copies that an import kept, and tells when it may be partial", async () => {
        const kept: KeptCopy = { entity: "teams", id: "t1", field: "members.1", target: { entity: "people", id: "p2" } };
        const { db } = client([
            json({ status: "import completed", kept_copies: [kept], kept_copies_total: 1 }),
            json({ error: "disk full", warning: "the import may be partial" }, 507),
        ]);
        const result = await db.admin.import({ teams: [] });
        assert.deepEqual(result.kept_copies, [kept]);
        assert.equal(result.kept_copies_total, 1);

        const error = await failure(db.admin.import({ teams: [] }));
        assert.equal(error.isStorageFull, true);
        assert.deepEqual(error.data, { error: "disk full", warning: "the import may be partial" });
    });

    it("never retries a write whose response is cut", async () => {
        await serve(cut('{"id":'), async (url, requests) => {
            const error = await failure(createClient(url, retrying).entity("books").create({ title: "a" }));
            assert.equal(error.code, "NETWORK_ERROR");
            assert.ok(error.message.startsWith(`POST /api/books received only part of the response from ${url}: `));
            assert.equal(requests(), 1);
        });
    });

    it("forgets the response of an earlier attempt", async () => {
        const broken = new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), {
            headers: { "X-Request-Id": "old" },
        });
        const { db } = client(
            [
                broken,
                () => {
                    throw new TypeError("connection refused");
                },
            ],
            { retries: 1, retryDelay: 1 },
        );
        const error = await failure(db.admin.export());
        assert.match(error.message, /could not reach ElysianDB at http:\/\/db\.test:8089: connection refused$/);
        assert.equal(error.requestId, undefined);
    });

    it("still says that an unreachable server could not be reached", async () => {
        const url = `http://127.0.0.1:${await closedPort()}`;
        const error = await failure(createClient(url).admin.export());
        assert.ok(error.message.startsWith(`GET /api/export could not reach ElysianDB at ${url}: `));
    });
});

describe("long error texts", () => {
    it("handles a long error text quickly", async () => {
        const body = "http:".repeat(40_000);
        const db = createClient("http://db.test", { fetch: mockFetchRaw(text(body, 500)) });

        const started = Date.now();
        const error = await failure(db.admin.stats());
        assert.ok(Date.now() - started < 3000);
        assert.equal(error.data, body);
    });
});

describe("printing a client", () => {
    const base = "http://name:address-value@db.test:8089";
    const values = ["address-value", "auth-value", "header-value"];

    function assertPrinted(value: unknown) {
        const printed = inspect(value, { depth: 10 }) + JSON.stringify(value);
        for (const text of values) assert.ok(!printed.includes(text), `${text} is printed in:\n${printed}`);
    }

    for (const auth of [
        { token: "auth-value" },
        { username: "name", password: "auth-value" },
        { session: "auth-value" },
    ]) {
        it(`prints the client without its settings (${Object.keys(auth).join(", ")})`, async () => {
            const sent: Array<Record<string, string>> = [];
            const db = createClient(base, {
                auth,
                headers: { "X-Key": "header-value" },
                fetch: (async (_input: unknown, init: RequestInit) => {
                    sent.push(init.headers as Record<string, string>);
                    return json({ transaction_id: "t1" });
                }) as unknown as typeof fetch,
            });

            const tx = await db.beginTransaction();
            for (const part of [db, db.auth, db.kv, db.admin, db.entity("books"), tx, { db }]) assertPrinted(part);

            assert.equal(db.url, base);
            assert.equal(sent[0]["X-Key"], "header-value");
            assert.ok(sent[0].Authorization || sent[0].Cookie);
        });
    }

    it("prints the client without its settings after the credentials change", async () => {
        const db = createClient(base, {
            fetch: (async () => json({ username: "admin", role: "admin" }, 200, { "Set-Cookie": "edb_session=auth-value; Path=/" })) as typeof fetch,
        });

        await db.auth.login("admin", "auth-value");
        assert.equal(db.auth.session, "auth-value");
        assertPrinted(db);

        db.auth.useToken("auth-value");
        assert.equal(db.auth.mode, "token");
        assertPrinted(db);

        db.auth.useBasic("name", "auth-value");
        assert.equal(db.auth.mode, "basic");
        assertPrinted(db);
    });
});

describe("server addresses", () => {
    const hanging = (async (_input: unknown, init: RequestInit) =>
        new Promise((_resolve, reject) => {
            init.signal!.addEventListener("abort", () => reject(new Error(`aborted ${String(_input)}`)));
        })) as unknown as typeof fetch;

    function assertPlain(error: ElysianDBError, secrets: string[]) {
        const shown = [inspect(error, { depth: 10 }), String(error.stack), error.url, error.message].join("\n");
        for (const secret of secrets) assert.ok(!shown.includes(secret), `${secret} is shown in:\n${shown}`);
    }

    const passwords: Array<[string, string[]]> = [
        ["hunter2secret", ["hunter2secret"]],
        ["first1half@second2half", ["first1half", "second2half"]],
        ["first1half second2half", ["first1half", "second2half"]],
        ["first1half/second2half", ["first1half", "second2half"]],
        ["13579/second2half", ["second2half"]],
        ["13579/in@middle/second2half", ["middle", "second2half"]],
        ["first1half?second2half", ["first1half", "second2half"]],
        ["first1half#second2half", ["first1half", "second2half"]],
    ];

    for (const [index, [password, secrets]] of passwords.entries()) {
        it(`gives a plain address in errors and hooks (form ${index + 1})`, async () => {
            const port = await closedPort();
            const base = `http://name:${password}@127.0.0.1:${port}`;
            const shown = `http://${/[/?#]/.test(password) ? "***@" : ""}127.0.0.1:${port}`;

            const unreachable = await failure(createClient(base).entity("books").list());
            assert.equal(unreachable.code, "NETWORK_ERROR");
            assert.equal(unreachable.url, `${shown}/api/books`);
            assert.ok(unreachable.message.startsWith(`GET /api/books could not reach ElysianDB at ${shown}: `));
            assertPlain(unreachable, secrets);

            const broken = new Response(
                new ReadableStream({ start: (c) => c.error(new TypeError(`terminated ${base}/api/books`)) }),
            );
            const replies: Array<[Response, string]> = [
                [broken, "NETWORK_ERROR"],
                [text(`bad address ${base}`, 400), "HTTP_ERROR"],
                [empty(308, { Location: `${base}/api/books` }), "HTTP_ERROR"],
                [text(`see ${base}/x`, 308, { Location: `//name:${password}@127.0.0.1:${port}/x` }), "HTTP_ERROR"],
            ];
            for (const [reply, code] of replies) {
                const sent: string[] = [];
                const hooked: string[] = [];
                const db = createClient(base, {
                    onRequest: ({ url }) => void hooked.push(url),
                    onResponse: ({ url }) => void hooked.push(url),
                    fetch: (async (input: RequestInfo | URL) => {
                        sent.push(String(input));
                        return reply;
                    }) as typeof fetch,
                });
                const error = await failure(db.entity("books").list());
                assert.equal(error.code, code);
                assert.equal(error.url, `${shown}/api/books`);
                assert.deepEqual(sent, [`${base}/api/books`]);
                assert.deepEqual(hooked, Array(reply === broken ? 1 : 2).fill(`${shown}/api/books`));
                assertPlain(error, secrets);
            }

            const slow = await failure(createClient(base, { fetch: hanging, timeout: 5 }).entity("books").list());
            assert.equal(slow.code, "TIMEOUT");
            assertPlain(slow, secrets);

            const controller = new AbortController();
            const pending = createClient(base, { fetch: hanging }).entity("books").list({}, { signal: controller.signal });
            setTimeout(() => controller.abort(), 5);
            const aborted = await failure(pending);
            assert.equal(aborted.code, "ABORTED");
            assertPlain(aborted, secrets);

            const invalid = await failure(createClient(base, { fetch: mockFetchRaw(text("cut")) }).admin.export());
            assert.equal(invalid.url, `${shown}/api/export`);
            assertPlain(invalid, secrets);
        });
    }

    it("sends the same request with and without hooks", async () => {
        const base = "http://name:hunter2secret@db.test:8089";
        const requests: Array<[string, unknown]> = [];
        const hooked: string[] = [];
        const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
            requests.push([String(input), { method: init!.method, headers: init!.headers, body: init!.body }]);
            return json([]);
        }) as typeof fetch;

        for (const hooks of [
            {},
            {
                onRequest: ({ url }: { url: string }) => void hooked.push(url),
                onResponse: ({ url }: { url: string }) => void hooked.push(url),
            },
        ]) {
            await createClient(base, { fetch: send, ...hooks }).entity("books").list({ limit: 2 });
        }

        assert.equal(requests[0][0], `${base}/api/books?limit=2`);
        assert.deepEqual(requests[1], requests[0]);
        assert.deepEqual(hooked, Array(2).fill("http://db.test:8089/api/books?limit=2"));
    });

    it("gives a plain address whatever its spelling", async () => {
        const failing = (async (input: RequestInfo | URL) => {
            throw new TypeError(`cannot reach ${String(input)}`);
        }) as typeof fetch;

        for (const [base, shown] of [
            ["name:hunter2secret@db.test:8089", "db.test:8089"],
            ["name:first/hunter2secret@db.test", "***@db.test"],
            ["http:/name:hunter2secret@db.test", "http:/db.test"],
            ["http:name:hunter2secret@db.test", "http:db.test"],
            ["HTTPS:\\\\name:hunter2secret@db.test", "HTTPS:\\\\db.test"],
            ["\\\\name:hunter2secret@db.test", "\\\\db.test"],
            ["//name:hunter2secret@db.test", "//db.test"],
            [" http://name:hunter2secret@db.test", " http://db.test"],
        ]) {
            const hooked: string[] = [];
            const options = { onRequest: ({ url }: { url: string }) => void hooked.push(url) };
            const error = await failure(createClient(base, { ...options, fetch: failing }).users.list());
            assert.equal(error.url, `${shown}/api/security/user`);
            assert.equal(
                error.message,
                `GET /api/security/user could not reach ElysianDB at ${shown}: cannot reach ${shown}/api/security/user`,
            );
            assert.deepEqual(hooked, [`${shown}/api/security/user`]);
            assertPlain(error, ["hunter2secret"]);

            assertPlain(await failure(createClient(base, { timeout: 2000 }).users.list()), ["hunter2secret"]);
        }
    });

    it("gives a plain address when fetch reports the normalized one", async () => {
        const failing = (async (input: RequestInfo | URL) => {
            throw new TypeError(`error sending request for url (${new URL(String(input)).href})`);
        }) as typeof fetch;

        const error = await failure(createClient("HTTP://Name:13579/hunter2 secret@db.test", { fetch: failing }).users.list());
        assertPlain(error, ["hunter2", "secret", "13579"]);
    });

    it("keeps the name and the codes of a cause, and nothing else", async () => {
        const base = "http://name:hunter2secret@db.test";
        const nested = { a: { b: { c: { d: { e: { f: base } } } } } };
        const loop: Record<string, unknown> = { password: "hunter2secret" };
        loop.self = loop;

        for (const extra of [
            {},
            { input: new URL(base) },
            { request: { url: new URL(base), nested } },
            { password: "hunter2secret", loop },
            { cause: Object.assign(new Error(`refused ${base}`), { code: "ECONNREFUSED", address: new URL(base) }) },
        ]) {
            const failing = (async (input: RequestInfo | URL) => {
                throw Object.assign(new TypeError(`cannot reach ${String(input)}`), { code: "UND_ERR" }, extra);
            }) as typeof fetch;

            const error = await failure(createClient(base, { fetch: failing }).users.list());
            const cause = error.cause as Error & { code?: string; cause?: Error & { code?: string } };
            assert.equal(cause.name, "TypeError");
            assert.equal(cause.code, "UND_ERR");
            assert.equal(cause.message, "cannot reach http://db.test/api/security/user");
            assert.equal(cause.cause?.code, "cause" in extra ? "ECONNREFUSED" : undefined);
            assertPlain(error, ["hunter2secret"]);
        }

        const throwing = (async () => {
            throw new URL(base);
        }) as typeof fetch;
        assertPlain(await failure(createClient(base, { fetch: throwing }).users.list()), ["hunter2secret"]);
    });

    it("keeps an @ of the path, and the cause when the address has no credentials", async () => {
        const cause = Object.assign(new TypeError("fetch failed"), { input: "kept" });
        const failing = (async () => {
            throw cause;
        }) as typeof fetch;

        for (const [base, shown] of [
            ["http://name@db.test", "http://db.test"],
            ["http://db.test/a@b", "http://***@b"],
            ["http://db.test", "http://db.test"],
            ["/proxy/a@b", "/proxy/a@b"],
        ]) {
            const error = await failure(createClient(base, { fetch: failing }).users.get("a@b"));
            assert.equal(error.url, `${shown}/api/security/user/a@b`);
            assert.equal(
                error.message,
                `GET /api/security/user/a@b could not reach ElysianDB at ${shown}: fetch failed`,
            );
            assert.equal((error.cause as Error).message, "fetch failed");
            assert.equal(error.cause === cause, base === shown);
        }
    });
});
