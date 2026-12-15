// Notion Cards — multi-user Worker (Cloudflare D1)
//
// Security model:
// - Passwords: PBKDF2-HMAC-SHA256, 600k iterations, per-user random salt.
// - Sessions: server-side rows in D1; only SHA-256 hashes of token secrets are
//   stored, so sessions are revocable and a DB leak leaks no live sessions.
// - Tenancy: every user-owned row is scoped by owner_id taken ONLY from the
//   authenticated session — never from client-supplied ids.
// - Billing: plan/plan_status columns are the server-side entitlement source
//   of truth (synced by Stripe webhooks later). PLAN_GATING_ENABLED=true
//   enforces paid plans on writes; keep it "false" until Stripe is live.

interface Env {
    ASSETS: Fetcher;
    DB: D1Database;
    AUTH_RATE_LIMITER: RateLimit;
    WRITE_RATE_LIMITER: RateLimit;
    PLAN_GATING_ENABLED?: string;
}

interface UserRow {
    id: string;
    email: string;
    password_hash: string;
    plan: string;
    plan_status: string;
    stripe_customer_id: string | null;
    created_at: string;
    updated_at: string;
}

interface RecordRow {
    id: string;
    owner_id: string;
    name: string;
    country: string;
    profile: string;
    app: string;
    notes: string;
    daily_talk_plan: string;
    rating1: number;
    rating2: number;
    rating3: number;
    rating4: number;
    rating5: number;
    inactive: number;
    flagged: number;
    notification: number;
    status: string;
    present: number;
    extra_properties: string;
    created_at: string;
    updated_at: string;
}

interface PendingRow {
    id: string;
    owner_id: string;
    app: string;
    title: string;
    candidate_ids: string;
    received_at: string;
}

class HttpError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

const sessionCookieName = "__Host-notion_cards";
const sessionLifetimeSeconds = 60 * 60 * 24 * 7;
const pbkdf2Iterations = 600_000;
const recordPageSize = 100;
// Same cost as a real hash so unknown-email logins take a similar time.
const dummyPasswordHash = `pbkdf2-sha256$${pbkdf2Iterations}$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;

function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}): Response {
    return Response.json(body, {
        status,
        headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
            "X-Frame-Options": "DENY",
            ...headers,
        },
    });
}

function base64UrlEncode(bytes: Uint8Array): string {
    let binary = "";
    bytes.forEach(byte => { binary += String.fromCharCode(byte); });
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
    return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
}

function randomToken(prefix = ""): string {
    return `${prefix}${base64UrlEncode(randomBytes(32))}`;
}

async function sha256Hex(value: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    let difference = 0;
    a.forEach((byte, index) => { difference |= byte ^ b[index]; });
    return difference === 0;
}

async function hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
        { name: "PBKDF2", salt, iterations: pbkdf2Iterations, hash: "SHA-256" }, key, 256
    );
    return `pbkdf2-sha256$${pbkdf2Iterations}$${base64UrlEncode(salt)}$${base64UrlEncode(new Uint8Array(bits))}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
    const parts = stored.split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 1 || iterations > 2_000_000) return false;
    let salt: Uint8Array<ArrayBuffer>;
    let expected: Uint8Array;
    try {
        salt = base64UrlDecode(parts[2]) as Uint8Array<ArrayBuffer>;
        expected = base64UrlDecode(parts[3]);
    } catch { return false; }
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
        { name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, expected.length * 8
    );
    return timingSafeEqual(new Uint8Array(bits), expected);
}

function normalizedName(value: string): string {
    return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

function findNameMatches<T extends { name: string }>(records: T[], title: string): T[] {
    const normalizedTitle = normalizedName(title.trim());
    if (!normalizedTitle) return [];
    return records.filter(record => {
        const parts = record.name.split(",").map(p => normalizedName(p.trim())).filter(Boolean);
        return parts.some(part => {
            if (part.length < 3) return false;
            const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return new RegExp(`(?<![\\w])${escaped}(?![\\w])`, "i").test(normalizedTitle);
        });
    });
}

async function readLimitedBody(request: Request, limit: number): Promise<string> {
    if (!request.body) throw new HttpError(400, "Invalid request body.");
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > limit) {
            await reader.cancel();
            throw new HttpError(413, "Request is too large.");
        }
        chunks.push(value);
    }
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(body);
}

async function readJsonBody(request: Request, limit = 32_000): Promise<Record<string, unknown>> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(await readLimitedBody(request, limit));
    } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, "Invalid request body.");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new HttpError(400, "Invalid request body.");
    }
    return parsed as Record<string, unknown>;
}

function verifySameOrigin(request: Request): void {
    if (request.headers.get("Origin") !== new URL(request.url).origin) {
        throw new HttpError(403, "Cross-origin requests are not allowed.");
    }
}

async function checkRateLimit(limiter: RateLimit | undefined, key: string): Promise<void> {
    if (!limiter) return;
    const { success } = await limiter.limit({ key });
    if (!success) throw new HttpError(429, "Too many requests. Try again in a minute.");
}

function clientIp(request: Request): string {
    return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

function getCookie(request: Request, name: string): string | undefined {
    return request.headers.get("Cookie")?.split(";")
        .map(cookie => cookie.trim())
        .find(cookie => cookie.startsWith(`${name}=`))
        ?.slice(name.length + 1);
}

function sessionCookieHeader(value: string, maxAge: number): string {
    return `${sessionCookieName}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

function publicUser(user: UserRow) {
    return { id: user.id, email: user.email, plan: user.plan, plan_status: user.plan_status };
}

function hasPaidAccess(user: UserRow): boolean {
    return user.plan === "pro" && (user.plan_status === "active" || user.plan_status === "trialing");
}

async function requirePaidPlan(env: Env, user: UserRow): Promise<void> {
    if (env.PLAN_GATING_ENABLED === "true" && !hasPaidAccess(user)) {
        throw new HttpError(402, "This feature requires a paid plan.");
    }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

interface AuthenticatedUser { user: UserRow; sessionId: string; }

async function createSession(env: Env, userId: string): Promise<string> {
    const sessionId = base64UrlEncode(randomBytes(16));
    const secret = base64UrlEncode(randomBytes(32));
    const expiresAt = new Date(Date.now() + sessionLifetimeSeconds * 1000).toISOString();
    await env.DB.prepare(
        "INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)"
    ).bind(sessionId, userId, await sha256Hex(secret), expiresAt).run();
    return `${sessionId}.${secret}`;
}

async function getAuthenticatedUser(request: Request, env: Env): Promise<AuthenticatedUser | null> {
    const token = getCookie(request, sessionCookieName);
    if (!token) return null;
    const dot = token.indexOf(".");
    if (dot <= 0 || dot === token.length - 1) return null;
    const sessionId = token.slice(0, dot);
    const secret = token.slice(dot + 1);
    const row = await env.DB.prepare(
        `SELECT s.id AS session_id, s.token_hash, s.expires_at,
                u.id, u.email, u.password_hash, u.plan, u.plan_status, u.stripe_customer_id, u.created_at, u.updated_at
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`
    ).bind(sessionId).first<Record<string, unknown>>();
    if (!row) return null;
    const expiresAt = String(row.expires_at);
    if (Number.isNaN(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()) {
        await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run();
        return null;
    }
    const suppliedHash = await sha256Hex(secret);
    const expectedBytes = new TextEncoder().encode(String(row.token_hash));
    const suppliedBytes = new TextEncoder().encode(suppliedHash);
    if (!timingSafeEqual(suppliedBytes, expectedBytes)) return null;
    const user: UserRow = {
        id: String(row.id), email: String(row.email), password_hash: String(row.password_hash),
        plan: String(row.plan), plan_status: String(row.plan_status),
        stripe_customer_id: row.stripe_customer_id == null ? null : String(row.stripe_customer_id),
        created_at: String(row.created_at), updated_at: String(row.updated_at),
    };
    return { user, sessionId };
}

async function requireAuth(request: Request, env: Env): Promise<AuthenticatedUser> {
    const auth = await getAuthenticatedUser(request, env);
    if (!auth) throw new HttpError(401, "Sign in to access the app.");
    return auth;
}

async function loginResponse(env: Env, user: UserRow): Promise<Response> {
    const token = await createSession(env, user.id);
    return jsonResponse(
        { authenticated: true, user: publicUser(user) }, 200,
        { "Set-Cookie": sessionCookieHeader(token, sessionLifetimeSeconds) }
    );
}

async function handleSignup(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
    verifySameOrigin(request);
    await checkRateLimit(env.AUTH_RATE_LIMITER, `signup:${clientIp(request)}`);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        throw new HttpError(400, "Enter a valid email address.");
    }
    if (password.length < 12 || password.length > 256) {
        throw new HttpError(400, "Password must be at least 12 characters.");
    }
    const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (existing) throw new HttpError(409, "An account with this email already exists.");
    const userId = crypto.randomUUID();
    try {
        await env.DB.prepare("INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)")
            .bind(userId, email, await hashPassword(password)).run();
    } catch {
        throw new HttpError(409, "An account with this email already exists.");
    }
    const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<UserRow>();
    if (!user) throw new HttpError(500, "Could not create the account. Try again.");
    return loginResponse(env, user);
}

async function handleLogin(request: Request, env: Env, body: Record<string, unknown>): Promise<Response> {
    verifySameOrigin(request);
    await checkRateLimit(env.AUTH_RATE_LIMITER, `login:${clientIp(request)}`);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const user = email
        ? await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>()
        : null;
    const passwordOk = await verifyPassword(password, user?.password_hash ?? dummyPasswordHash);
    if (!user || !passwordOk) throw new HttpError(401, "Incorrect email or password.");
    return loginResponse(env, user);
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
    verifySameOrigin(request);
    const token = getCookie(request, sessionCookieName);
    if (token) {
        const dot = token.indexOf(".");
        if (dot > 0) {
            await env.DB.prepare("DELETE FROM sessions WHERE id = ?")
                .bind(token.slice(0, dot)).run();
        }
    }
    return jsonResponse({ authenticated: false }, 200, { "Set-Cookie": sessionCookieHeader("", 0) });
}

async function handleSession(request: Request, env: Env): Promise<Response> {
    if (request.method === "GET") {
        const auth = await getAuthenticatedUser(request, env);
        return jsonResponse(auth
            ? { authenticated: true, user: publicUser(auth.user) }
            : { authenticated: false });
    }
    if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
    const body = await readJsonBody(request, 4096);
    if (body.action === "logout") return handleLogout(request, env);
    if (body.action === "login") return handleLogin(request, env, body);
    if (body.action === "signup") return handleSignup(request, env, body);
    throw new HttpError(400, "Invalid request body.");
}

// ---------------------------------------------------------------------------
// Records (same JSON shape the existing UI consumes)
// ---------------------------------------------------------------------------

function toRecord(row: RecordRow) {
    let extra: Record<string, unknown> = {};
    try { extra = JSON.parse(row.extra_properties || "{}") as Record<string, unknown>; } catch { extra = {}; }
    const rating1 = row.rating1 ?? 0, rating2 = row.rating2 ?? 0, rating3 = row.rating3 ?? 0;
    const rating4 = row.rating4 ?? 0, rating5 = row.rating5 ?? 0;
    const inactive = Boolean(row.inactive);
    return {
        id: row.id,
        name: row.name,
        country: row.country ?? "",
        profile: row.profile ?? "",
        app: row.app ?? "",
        notes: row.notes ?? "",
        dailyTalkPlan: row.daily_talk_plan ?? "",
        rating1, rating2, rating3, rating4, rating5,
        score: inactive ? 0 : rating1 + rating2 + rating3 + rating4 + rating5,
        inactive,
        notification: Boolean(row.notification),
        flagged: Boolean(row.flagged),
        flaggedAvailable: true,
        status: row.status ?? "",
        present: Boolean(row.present),
        notion_properties: extra,
        created_at: row.created_at,
        updated_at: row.updated_at,
    };
}

type RecordInputValue = string | number | boolean;
type RecordInput = Partial<Record<string, RecordInputValue>>;

const textFieldMax: Record<string, number> = {
    name: 500, country: 2000, profile: 2000, app: 2000, notes: 5000, dailyTalkPlan: 5000, status: 100,
};
const recordFieldLabels: Record<string, string> = {
    name: "Name", country: "Country", profile: "Profile", app: "App", notes: "Notes",
    dailyTalkPlan: "Daily Talk Plan", status: "Status",
    rating1: "Rating 1", rating2: "Rating 2", rating3: "Rating 3", rating4: "Rating 4", rating5: "Rating 5",
    inactive: "Inactive", flagged: "Flagged", notification: "Notification", present: "Present",
};
const allowedRecordFields = new Set(Object.keys(recordFieldLabels));

function parseRecordInput(body: Record<string, unknown>, isCreate: boolean): RecordInput {
    if (Object.keys(body).some(key => !allowedRecordFields.has(key))) {
        throw new HttpError(400, "The request includes an unsupported field.");
    }
    const result: RecordInput = {};
    for (const [field, value] of Object.entries(body)) {
        if (field === "inactive" || field === "flagged" || field === "notification" || field === "present") {
            if (typeof value !== "boolean") throw new HttpError(400, `${recordFieldLabels[field]} must be a checkbox value.`);
            result[field] = value;
            continue;
        }
        if (field.startsWith("rating")) {
            if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1_000_000) {
                throw new HttpError(400, `${recordFieldLabels[field]} must be a valid number.`);
            }
            result[field] = value;
            continue;
        }
        if (typeof value !== "string") throw new HttpError(400, `${recordFieldLabels[field]} must be text.`);
        const maxLength = textFieldMax[field] ?? 2000;
        if (value.length > maxLength) throw new HttpError(400, `${recordFieldLabels[field]} is too long.`);
        result[field] = value;
    }
    if (isCreate && (typeof result.name !== "string" || !result.name.trim())) {
        throw new HttpError(400, "Name is required.");
    }
    if (typeof result.name === "string" && !result.name.trim()) {
        throw new HttpError(400, "Name cannot be empty.");
    }
    if (!isCreate && Object.keys(result).length === 0) {
        throw new HttpError(400, "At least one field is required.");
    }
    if (typeof result.name === "string") result.name = result.name.trim();
    return result;
}

const columnForField: Record<string, string> = {
    name: "name", country: "country", profile: "profile", app: "app", notes: "notes",
    dailyTalkPlan: "daily_talk_plan", status: "status",
    rating1: "rating1", rating2: "rating2", rating3: "rating3", rating4: "rating4", rating5: "rating5",
    inactive: "inactive", flagged: "flagged", notification: "notification", present: "present",
};

function dbValue(field: string, value: RecordInputValue | undefined): string | number {
    if (field === "inactive" || field === "flagged" || field === "notification" || field === "present") {
        return value ? 1 : 0;
    }
    if (typeof value === "string" || typeof value === "number") return value;
    return "";
}

const schemaFields = {
    name: { label: "Name", available: true, type: "title" },
    country: { label: "Country", available: true, type: "rich_text" },
    profile: { label: "Profile", available: true, type: "rich_text" },
    app: { label: "App", available: true, type: "rich_text" },
    notes: { label: "Notes", available: true, type: "rich_text" },
    dailyTalkPlan: { label: "Daily Talk Plan", available: true, type: "rich_text" },
    rating1: { label: "Rating 1", available: true, type: "number" },
    rating2: { label: "Rating 2", available: true, type: "number" },
    rating3: { label: "Rating 3", available: true, type: "number" },
    rating4: { label: "Rating 4", available: true, type: "number" },
    rating5: { label: "Rating 5", available: true, type: "number" },
    inactive: { label: "Inactive", available: true, type: "checkbox" },
    flagged: { label: "Flagged", available: true, type: "checkbox" },
};

async function getOwnedRecord(env: Env, ownerId: string, id: string): Promise<RecordRow | null> {
    return env.DB.prepare("SELECT * FROM records WHERE id = ? AND owner_id = ?")
        .bind(id, ownerId).first<RecordRow>();
}

async function createRecord(request: Request, env: Env, user: UserRow): Promise<string> {
    verifySameOrigin(request);
    await requirePaidPlan(env, user);
    const input = parseRecordInput(await readJsonBody(request), true);
    const id = crypto.randomUUID();
    const columns = ["id", "owner_id"] as string[];
    const values: (string | number)[] = [id, user.id];
    for (const [field, value] of Object.entries(input)) {
        columns.push(columnForField[field]);
        values.push(dbValue(field, value));
    }
    const placeholders = columns.map(() => "?").join(", ");
    await env.DB.prepare(`INSERT INTO records (${columns.join(", ")}) VALUES (${placeholders})`)
        .bind(...values).run();
    return id;
}

async function updateRecord(request: Request, env: Env, user: UserRow, id: string): Promise<void> {
    verifySameOrigin(request);
    await requirePaidPlan(env, user);
    const input = parseRecordInput(await readJsonBody(request), false);
    const sets: string[] = [];
    const values: (string | number)[] = [];
    for (const [field, value] of Object.entries(input)) {
        sets.push(`${columnForField[field]} = ?`);
        values.push(dbValue(field, value));
    }
    sets.push("updated_at = datetime('now')");
    values.push(id, user.id);
    const result = await env.DB.prepare(
        `UPDATE records SET ${sets.join(", ")} WHERE id = ? AND owner_id = ?`
    ).bind(...values).run();
    const meta = result.meta as unknown as { changes?: number };
    if (!meta || (meta.changes ?? 0) === 0) throw new HttpError(404, "Record not found.");
}

async function deleteRecord(env: Env, user: UserRow, id: string): Promise<void> {
    const result = await env.DB.prepare("DELETE FROM records WHERE id = ? AND owner_id = ?")
        .bind(id, user.id).run();
    const meta = result.meta as unknown as { changes?: number };
    if (!meta || (meta.changes ?? 0) === 0) throw new HttpError(404, "Record not found.");
}

async function setRecordFlag(env: Env, user: UserRow, id: string, field: "notification" | "present", checked: boolean): Promise<void> {
    const column = field === "notification" ? "notification" : "present";
    const result = await env.DB.prepare(
        `UPDATE records SET ${column} = ?, updated_at = datetime('now') WHERE id = ? AND owner_id = ?`
    ).bind(checked ? 1 : 0, id, user.id).run();
    const meta = result.meta as unknown as { changes?: number };
    if (!meta || (meta.changes ?? 0) === 0) throw new HttpError(404, "Record not found.");
}

function toPending(row: PendingRow) {
    let candidates: string[] = [];
    try { candidates = JSON.parse(row.candidate_ids || "[]") as string[]; } catch { candidates = []; }
    return { id: row.id, app: row.app, title: row.title, receivedAt: row.received_at, candidateIds: candidates };
}

async function prunePending(env: Env, ownerId: string): Promise<void> {
    await env.DB.prepare(
        "DELETE FROM pending_notifications WHERE owner_id = ? AND received_at < datetime('now','-7 days')"
    ).bind(ownerId).run();
    await env.DB.prepare(
        `DELETE FROM pending_notifications WHERE owner_id = ? AND id IN (
           SELECT id FROM pending_notifications WHERE owner_id = ? ORDER BY received_at DESC LIMIT -1 OFFSET 100)`
    ).bind(ownerId, ownerId).run();
}

async function handleWebhook(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
    const authorization = request.headers.get("Authorization") ?? "";
    const supplied = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
    if (!supplied) throw new HttpError(401, "Invalid webhook credential.");
    await checkRateLimit(env.WRITE_RATE_LIMITER, `webhook:${await sha256Hex(supplied)}`);
    const hash = await sha256Hex(supplied);
    const auth = await env.DB.prepare(
        "SELECT w.id AS token_id, w.owner_id AS owner_id, u.plan AS plan, u.plan_status AS plan_status FROM webhook_tokens w JOIN users u ON u.id = w.owner_id WHERE w.token_hash = ?"
    ).bind(hash).first<{ token_id: string; owner_id: string; plan: string; plan_status: string }>();
    if (!auth) throw new HttpError(401, "Invalid webhook credential.");
    const ownerId = auth.owner_id;
    const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    let payload: Record<string, unknown>;
    if (contentType === "application/x-www-form-urlencoded") {
        const form = new URLSearchParams(await readLimitedBody(request, 4096));
        payload = { app: form.get("app"), title: form.get("title") };
    } else {
        payload = await readJsonBody(request, 4096);
    }
    if (typeof payload.app !== "string" || !payload.app.trim() || payload.app.length > 100) {
        throw new HttpError(400, "App must be a non-empty label of at most 100 characters.");
    }
    if (typeof payload.title !== "string" || payload.title.length > 500) {
        throw new HttpError(400, "Title must be text of at most 500 characters.");
    }
    const app = payload.app.trim();
    const title = payload.title.trim();
    const rows = await env.DB.prepare(
        "SELECT * FROM records WHERE owner_id = ? AND inactive = 0"
    ).bind(ownerId).all<RecordRow>();
    const active = (rows.results ?? []).map(row => ({ id: row.id, name: row.name, app: row.app }));
    const appRecords = active.filter(record => normalizedName(record.app) === normalizedName(app));
    const candidates = findNameMatches(appRecords, title);
    if (candidates.length === 0) return jsonResponse({ result: "ignored", matched: 0 });
    if (candidates.length === 1) {
        await env.DB.prepare(
            "UPDATE records SET notification = 1, updated_at = datetime('now') WHERE id = ? AND owner_id = ?"
        ).bind(candidates[0].id, ownerId).run();
        return jsonResponse({ result: "matched", matched: 1 });
    }
    await prunePending(env, ownerId);
    const duplicate = await env.DB.prepare(
        "SELECT id FROM pending_notifications WHERE owner_id = ? AND app = ? AND title = ? AND received_at >= datetime('now','-2 minutes') ORDER BY received_at DESC LIMIT 1"
    ).bind(ownerId, app, title).first<{ id: string }>();
    if (duplicate) return jsonResponse({ result: "ambiguous", candidateCount: candidates.length, duplicate: true }, 202);
    const id = crypto.randomUUID();
    await env.DB.prepare(
        "INSERT INTO pending_notifications (id, owner_id, app, title, candidate_ids, received_at) VALUES (?, ?, ?, ?, ?, datetime('now'))"
    ).bind(id, ownerId, app, title, JSON.stringify(candidates.map(c => c.id))).run();
    return jsonResponse({ result: "ambiguous", candidateCount: candidates.length }, 202);
}

const recordIdRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handleApi(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/session") return handleSession(request, env);
    if (path === "/api/webhook/notification") return handleWebhook(request, env);

    const { user } = await requireAuth(request, env);
    const isWrite = request.method !== "GET";
    if (isWrite) await checkRateLimit(env.WRITE_RATE_LIMITER, `write:${user.id}`);

    if (path === "/api/records" && request.method === "GET") {
        const cursorRaw = url.searchParams.get("cursor");
        const offset = cursorRaw === null ? 0 : Number(cursorRaw);
        if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
            throw new HttpError(400, "Invalid cursor.");
        }
        const { results } = await env.DB.prepare(
            "SELECT * FROM records WHERE owner_id = ? ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?"
        ).bind(user.id, recordPageSize + 1, offset).all<RecordRow>();
        const rows = results ?? [];
        const hasMore = rows.length > recordPageSize;
        const page = hasMore ? rows.slice(0, recordPageSize) : rows;
        return jsonResponse({ records: page.map(toRecord), nextCursor: hasMore ? String(offset + recordPageSize) : null });
    }

    if (path === "/api/schema" && request.method === "GET") {
        return jsonResponse({ fields: schemaFields });
    }

    if (path === "/api/records" && request.method === "POST") {
        return jsonResponse({ id: await createRecord(request, env, user) }, 201);
    }

    if (path === "/api/notifications/pending" && request.method === "GET") {
        await prunePending(env, user.id);
        const { results } = await env.DB.prepare(
            "SELECT * FROM pending_notifications WHERE owner_id = ? ORDER BY received_at DESC"
        ).bind(user.id).all<PendingRow>();
        return jsonResponse({ notifications: (results ?? []).map(toPending) });
    }

    if (path === "/api/notifications/pending" && request.method === "DELETE") {
        verifySameOrigin(request);
        await env.DB.prepare("DELETE FROM pending_notifications WHERE owner_id = ?").bind(user.id).run();
        return jsonResponse({ deleted: true });
    }

    const resolveMatch = /^\/api\/notifications\/pending\/([^/]+)\/resolve$/.exec(path);
    if (resolveMatch && request.method === "POST") {
        verifySameOrigin(request);
        const body = await readJsonBody(request, 1024);
        if (typeof body.recordId !== "string" || !recordIdRe.test(body.recordId)) {
            throw new HttpError(400, "A recordId is required.");
        }
        const notificationId = decodeURIComponent(resolveMatch[1]);
        const pending = await env.DB.prepare(
            "SELECT * FROM pending_notifications WHERE id = ? AND owner_id = ?"
        ).bind(notificationId, user.id).first<PendingRow>();
        if (!pending) throw new HttpError(404, "Notification not found.");
        const target = await getOwnedRecord(env, user.id, body.recordId);
        if (!target || target.inactive) throw new HttpError(404, "Choose an active record from your records.");
        await setRecordFlag(env, user, body.recordId, "notification", true);
        await env.DB.prepare("DELETE FROM pending_notifications WHERE id = ? AND owner_id = ?")
            .bind(notificationId, user.id).run();
        return jsonResponse({ updated: true });
    }

    const removeMatch = /^\/api\/notifications\/pending\/([^/]+)$/.exec(path);
    if (removeMatch && request.method === "DELETE") {
        verifySameOrigin(request);
        const notificationId = decodeURIComponent(removeMatch[1]);
        await env.DB.prepare("DELETE FROM pending_notifications WHERE id = ? AND owner_id = ?")
            .bind(notificationId, user.id).run();
        return jsonResponse({ deleted: true });
    }

    const readMatch = /^\/api\/records\/([^/]+)\/read$/.exec(path);
    if (readMatch && request.method === "PATCH") {
        verifySameOrigin(request);
        const id = decodeURIComponent(readMatch[1]);
        if (!recordIdRe.test(id)) throw new HttpError(400, "Invalid record ID.");
        await setRecordFlag(env, user, id, "notification", false);
        return jsonResponse({ updated: true });
    }

    const presenceMatch = /^\/api\/records\/([^/]+)\/presence$/.exec(path);
    if (presenceMatch && request.method === "PATCH") {
        verifySameOrigin(request);
        const id = decodeURIComponent(presenceMatch[1]);
        if (!recordIdRe.test(id)) throw new HttpError(400, "Invalid record ID.");
        const existing = await getOwnedRecord(env, user.id, id);
        if (!existing) throw new HttpError(404, "Record not found.");
        if (normalizedName(existing.status ?? "") !== "absent") {
            throw new HttpError(409, 'This record is no longer marked "Absent". Refresh and try again.');
        }
        await setRecordFlag(env, user, id, "present", true);
        return jsonResponse({ updated: true });
    }

    const recordMatch = /^\/api\/records\/([^/]+)$/.exec(path);
    if (recordMatch) {
        const id = decodeURIComponent(recordMatch[1]);
        if (!recordIdRe.test(id)) throw new HttpError(400, "Invalid record ID.");
        if (request.method === "PATCH") {
            await updateRecord(request, env, user, id);
            return jsonResponse({ updated: true });
        }
        if (request.method === "DELETE") {
            verifySameOrigin(request);
            await requirePaidPlan(env, user);
            await deleteRecord(env, user, id);
            return jsonResponse({ deleted: true });
        }
    }

    // Per-user webhook token management (raw token returned once on create).
    if (path === "/api/webhook-tokens" && request.method === "GET") {
        const { results } = await env.DB.prepare(
            "SELECT id, label, last_used_at, created_at FROM webhook_tokens WHERE owner_id = ? ORDER BY created_at DESC"
        ).bind(user.id).all();
        return jsonResponse({ tokens: results ?? [] });
    }
    if (path === "/api/webhook-tokens" && request.method === "POST") {
        verifySameOrigin(request);
        const body = await readJsonBody(request, 1024);
        const label = typeof body.label === "string" ? body.label.slice(0, 100) : "";
        const raw = randomToken("wh_");
        const id = crypto.randomUUID();
        await env.DB.prepare("INSERT INTO webhook_tokens (id, owner_id, token_hash, label) VALUES (?, ?, ?, ?)")
            .bind(id, user.id, await sha256Hex(raw), label).run();
        return jsonResponse({ id, token: raw, label }, 201);
    }
    const tokenMatch = /^\/api\/webhook-tokens\/([^/]+)$/.exec(path);
    if (tokenMatch && request.method === "DELETE") {
        verifySameOrigin(request);
        await env.DB.prepare("DELETE FROM webhook_tokens WHERE id = ? AND owner_id = ?")
            .bind(decodeURIComponent(tokenMatch[1]), user.id).run();
        return jsonResponse({ deleted: true });
    }

    throw new HttpError(404, "API endpoint not found.");
}

function securityHeaders(nonce: string): Record<string, string> {
    return {
        "Content-Security-Policy": [
            "default-src 'self'",
            `script-src 'self' 'nonce-${nonce}'`,
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' https://flagcdn.com data:",
            "font-src 'self'",
            "connect-src 'self'",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "frame-ancestors 'none'",
        ].join("; "),
        "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
        "X-Frame-Options": "DENY",
    };
}

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);
        try {
            if (url.pathname.startsWith("/api/")) {
                return await handleApi(request, env);
            }
            const nonce = base64UrlEncode(randomBytes(16));
            const response = await env.ASSETS.fetch(request);
            if (url.pathname === "/" || url.pathname.endsWith(".html")) {
                const html = await response.text();
                const nonceHtml = html.replace("<script>", `<script nonce="${nonce}">`);
                const headers = new Headers(response.headers);
                headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
                for (const [key, value] of Object.entries(securityHeaders(nonce))) {
                    headers.set(key, value);
                }
                return new Response(nonceHtml, { status: response.status, statusText: response.statusText, headers });
            }
            return response;
        } catch (error) {
            if (error instanceof HttpError) return jsonResponse({ error: error.message }, error.status);
            console.error("Application request failed:", error);
            return jsonResponse({ error: "The request could not be completed." }, 500);
        }
    },
};
