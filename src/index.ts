interface Env {
    ASSETS: Fetcher;
    LOGIN_RATE_LIMITER: RateLimit;
    NOTIFICATION_QUEUE: DurableObjectNamespace;
    NOTION_API_KEY: string;
    NOTION_DATABASE_ID: string;
    APP_PASSPHRASE: string;
    APP_SESSION_SECRET: string;
    WEBHOOK_SECRET: string;
}

interface PendingNotification {
    id: string;
    app: string;
    title: string;
    receivedAt: string;
    candidateIds: string[];
}

interface NotionText {
    plain_text?: string;
}

interface NotionOption {
    name: string;
}

interface NotionSchemaProperty {
    type: string;
    select?: { options?: NotionOption[] };
    status?: { options?: NotionOption[] };
}

interface NotionProperty {
    type: string;
    title?: NotionText[];
    rich_text?: NotionText[];
    number?: number | null;
    checkbox?: boolean;
    select?: NotionOption | null;
    status?: NotionOption | null;
    multi_select?: NotionOption[];
    date?: { start: string; end?: string | null } | null;
    formula?: {
        type: string;
        string?: string | null;
        number?: number | null;
        boolean?: boolean | null;
        date?: { start: string; end?: string | null } | null;
    };
    url?: string | null;
    email?: string | null;
    phone_number?: string | null;
    people?: { name?: string }[];
    files?: { name: string }[];
    rollup?: {
        type: string;
        number?: number | null;
        date?: { start: string; end?: string | null } | null;
        array?: unknown[];
    };
}

interface NotionPage {
    id: string;
    archived?: boolean;
    parent?: {
        type?: string;
        database_id?: string;
        data_source_id?: string;
    };
    properties?: Record<string, NotionProperty>;
}

interface NotionDataSource {
    id: string;
    properties?: Record<string, NotionSchemaProperty>;
}

interface NotionDatabase {
    data_sources?: NotionDataSource[];
}

interface NotionQueryResult {
    results: NotionPage[];
    has_more: boolean;
    next_cursor?: string;
}

class HttpError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

const notionVersion = "2025-09-03";
const sessionCookieName = "__Host-notion_cards";
const sessionLifetimeSeconds = 60 * 60 * 24 * 7;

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
            // Match whole words only: part must appear surrounded by word boundaries in the title
            const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return new RegExp(`(?<![\\w])${escaped}(?![\\w])`, "i").test(normalizedTitle);
        });
    });
}

function findProperty<T extends { type: string }>(
    properties: Record<string, T>,
    ...names: string[]
): [string, T] | undefined {
    const wanted = new Set(names.map(normalizedName));
    return Object.entries(properties).find(([name]) => wanted.has(normalizedName(name.trim())));
}

function propertyValue(property: NotionProperty | undefined): unknown {
    if (!property) return null;

    switch (property.type) {
        case "title":
            return property.title?.map(part => part.plain_text ?? "").join("") ?? "";
        case "rich_text":
            return property.rich_text?.map(part => part.plain_text ?? "").join("") ?? "";
        case "number":
            return property.number;
        case "checkbox":
            return property.checkbox;
        case "select":
            return property.select?.name ?? null;
        case "status":
            return property.status?.name ?? null;
        case "multi_select":
            return property.multi_select?.map(option => option.name) ?? [];
        case "date":
            return property.date;
        case "formula":
            if (property.formula?.type === "string") return property.formula.string ?? null;
            if (property.formula?.type === "number") return property.formula.number ?? null;
            if (property.formula?.type === "boolean") return property.formula.boolean ?? null;
            if (property.formula?.type === "date") return property.formula.date ?? null;
            return null;
        case "url":
            return property.url;
        case "email":
            return property.email;
        case "phone_number":
            return property.phone_number;
        case "people":
            return property.people?.map(person => person.name ?? "") ?? [];
        case "files":
            return property.files?.map(file => file.name) ?? [];
        case "rollup":
            if (property.rollup?.type === "number") return property.rollup.number ?? null;
            if (property.rollup?.type === "date") return property.rollup.date ?? null;
            if (property.rollup?.type === "array") return property.rollup.array ?? null;
            return null;
        default:
            return null;
    }
}

function numberValue(properties: Record<string, NotionProperty>, ...names: string[]): number {
    const value = propertyValue(findProperty(properties, ...names)?.[1]);
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

const editableFieldDefinitions = {
    name: { label: "Name", names: [], types: ["title"] },
    country: { label: "Country", names: ["Country"], types: ["rich_text", "select"] },
    profile: { label: "Profile", names: ["Profile"], types: ["rich_text"] },
    rating1: { label: "Rating 1", names: ["Rating 1"], types: ["number"] },
    rating2: { label: "Rating 2", names: ["Rating 2"], types: ["number"] },
    rating3: { label: "Rating 3", names: ["Rating 3"], types: ["number"] },
    rating4: { label: "Rating 4", names: ["Rating 4"], types: ["number"] },
    rating5: { label: "Rating 5", names: ["Rating 5"], types: ["number"] },
    notes: { label: "Notes", names: ["Notes"], types: ["rich_text"] },
    dailyTalkPlan: { label: "Daily Talk Plan", names: ["Daily Talk Plan"], types: ["rich_text"] },
    app: { label: "App", names: ["App"], types: ["rich_text"] },
    inactive: { label: "Inactive", names: ["Inactive"], types: ["checkbox"] },
    flagged: { label: "Flagged", names: ["Flagged"], types: ["checkbox"] },
} as const;

type EditableField = keyof typeof editableFieldDefinitions;
type RecordInputValue = string | number | boolean;

function editableProperties(dataSource: NotionDataSource) {
    const properties = dataSource.properties ?? {};
    const titleProperty = Object.entries(properties).find(([, property]) => property.type === "title");

    return Object.fromEntries(
        Object.entries(editableFieldDefinitions).map(([field, definition]) => {
            const entry = field === "name"
                ? titleProperty
                : findProperty(properties, ...definition.names);
            const property = entry?.[1] as NotionSchemaProperty | undefined;
            const available = Boolean(property && definition.types.some(type => type === property.type));
            const options = property?.type === "select"
                ? property.select?.options?.map(option => option.name) ?? []
                : property?.type === "status"
                    ? property.status?.options?.map(option => option.name) ?? []
                    : [];

            return [field, {
                label: definition.label,
                available,
                propertyName: available ? entry?.[0] : undefined,
                type: available ? property?.type : undefined,
                options,
            }];
        })
    );
}

function toRecord(page: NotionPage) {
    const properties = page.properties ?? {};
    const flaggedProperty = findProperty(properties, ...editableFieldDefinitions.flagged.names);
    const status = propertyValue(findProperty(properties, "Status")?.[1]);
    const titleEntry = Object.entries(properties).find(([, property]) => property.type === "title");
    const allProperties = Object.fromEntries(
        Object.entries(properties)
            .filter(([name]) => name !== titleEntry?.[0])
            .map(([name, property]) => [name, propertyValue(property)])
    );
    const text = (...names: string[]) => {
        const value = propertyValue(findProperty(properties, ...names)?.[1]);
        return value == null ? "" : String(value);
    };
    const rating1 = numberValue(properties, "Rating 1");
    const rating2 = numberValue(properties, "Rating 2");
    const rating3 = numberValue(properties, "Rating 3");
    const rating4 = numberValue(properties, "Rating 4");
    const rating5 = numberValue(properties, "Rating 5");
    const inactive = Boolean(propertyValue(findProperty(properties, "Inactive")?.[1]));

    return {
        id: page.id,
        name: String(propertyValue(titleEntry?.[1]) ?? ""),
        country: text("Country"),
        profile: text("Profile"),
        app: text("App"),
        notes: text("Notes"),
        dailyTalkPlan: text(...editableFieldDefinitions.dailyTalkPlan.names),
        rating1, rating2, rating3, rating4, rating5,
        score: inactive ? 0 : rating1 + rating2 + rating3 + rating4 + rating5,
        inactive,
        notification: Boolean(propertyValue(findProperty(properties, "Notification")?.[1])),
        flagged: Boolean(propertyValue(flaggedProperty?.[1])),
        flaggedAvailable: flaggedProperty?.[1].type === "checkbox",
        status: typeof status === "string" ? status : "",
        present: Boolean(propertyValue(findProperty(properties, "Present")?.[1])),
        notion_properties: allProperties,
    };
}

export class NotificationQueue {
    constructor(private readonly ctx: DurableObjectState) {
        this.ctx.storage.sql.exec(`
            CREATE TABLE IF NOT EXISTS pending_notifications (
                id TEXT PRIMARY KEY,
                app TEXT NOT NULL,
                title TEXT NOT NULL,
                received_at TEXT NOT NULL,
                candidate_ids TEXT NOT NULL
            )
        `);
    }

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);

        if (url.pathname === "/enqueue" && request.method === "POST") {
            const input = await request.json() as Omit<PendingNotification, "id">;
            const duplicate = this.ctx.storage.sql.exec<{ id: string }>(
                `SELECT id FROM pending_notifications
                 WHERE app = ? AND title = ? AND received_at >= ?
                 ORDER BY received_at DESC LIMIT 1`,
                input.app,
                input.title,
                new Date(Date.now() - 2 * 60 * 1000).toISOString()
            ).toArray()[0];
            if (duplicate) return Response.json({ id: duplicate.id, duplicate: true });

            const id = crypto.randomUUID();
            this.ctx.storage.sql.exec(
                `DELETE FROM pending_notifications WHERE received_at < ?`,
                new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
            );
            this.ctx.storage.sql.exec(
                `INSERT INTO pending_notifications (id, app, title, received_at, candidate_ids)
                 VALUES (?, ?, ?, ?, ?)`,
                id,
                input.app,
                input.title,
                input.receivedAt,
                JSON.stringify(input.candidateIds)
            );
            const expiredOverflow = this.ctx.storage.sql.exec<{ id: string }>(
                `SELECT id FROM pending_notifications
                 ORDER BY received_at DESC LIMIT -1 OFFSET 100`
            ).toArray();
            expiredOverflow.forEach(row => {
                this.ctx.storage.sql.exec(
                    `DELETE FROM pending_notifications WHERE id = ?`,
                    row.id
                );
            });
            return Response.json({ id });
        }

        if (url.pathname === "/pending" && request.method === "GET") {
            const rows = this.ctx.storage.sql.exec<{
                id: string;
                app: string;
                title: string;
                received_at: string;
                candidate_ids: string;
            }>(
                `SELECT id, app, title, received_at, candidate_ids
                 FROM pending_notifications ORDER BY received_at DESC`
            ).toArray();
            const notifications: PendingNotification[] = rows.map(row => ({
                id: row.id,
                app: row.app,
                title: row.title,
                receivedAt: row.received_at,
                candidateIds: JSON.parse(row.candidate_ids) as string[],
            }));
            return Response.json({ notifications });
        }

        if (url.pathname === "/pending" && request.method === "DELETE") {
            this.ctx.storage.sql.exec(`DELETE FROM pending_notifications`);
            return Response.json({ deleted: true });
        }

        const notificationId = /^\/pending\/([^/]+)$/.exec(url.pathname)?.[1];
        if (notificationId && request.method === "GET") {
            const row = this.ctx.storage.sql.exec<{
                id: string;
                app: string;
                title: string;
                received_at: string;
                candidate_ids: string;
            }>(
                `SELECT id, app, title, received_at, candidate_ids
                 FROM pending_notifications WHERE id = ?`,
                notificationId
            ).toArray()[0];
            if (!row) return Response.json({ error: "Notification not found." }, { status: 404 });
            return Response.json({
                notification: {
                    id: row.id,
                    app: row.app,
                    title: row.title,
                    receivedAt: row.received_at,
                    candidateIds: JSON.parse(row.candidate_ids) as string[],
                } satisfies PendingNotification,
            });
        }

        if (notificationId && request.method === "DELETE") {
            this.ctx.storage.sql.exec(
                `DELETE FROM pending_notifications WHERE id = ?`,
                notificationId
            );
            return Response.json({ deleted: true });
        }

        return Response.json({ error: "Queue endpoint not found." }, { status: 404 });
    }
}

function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}): Response {
    return Response.json(body, {
        status,
        headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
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

async function signSession(payload: string, secret: string): Promise<Uint8Array> {
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
}

function getCookie(request: Request, name: string): string | undefined {
    return request.headers.get("Cookie")?.split(";")
        .map(cookie => cookie.trim())
        .find(cookie => cookie.startsWith(`${name}=`))
        ?.slice(name.length + 1);
}

async function hasValidSession(request: Request, env: Env): Promise<boolean> {
    if (env.APP_SESSION_SECRET.length < 32) {
        throw new Error("APP_SESSION_SECRET must contain at least 32 characters.");
    }

    const token = getCookie(request, sessionCookieName);
    if (!token) return false;
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra) return false;

    try {
        const expected = await signSession(payload, env.APP_SESSION_SECRET);
        const supplied = base64UrlDecode(signature);
        if (expected.length !== supplied.length) return false;

        let difference = 0;
        expected.forEach((byte, index) => { difference |= byte ^ supplied[index]; });
        if (difference !== 0) return false;

        const [expiresAt, nonce] = new TextDecoder().decode(base64UrlDecode(payload)).split(".");
        return Boolean(nonce) && Number(expiresAt) > Math.floor(Date.now() / 1000);
    } catch {
        return false;
    }
}

function sessionCookie(value: string, maxAge: number): string {
    return `${sessionCookieName}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

function verifySameOrigin(request: Request): void {
    if (request.headers.get("Origin") !== new URL(request.url).origin) {
        throw new HttpError(403, "Cross-origin requests are not allowed.");
    }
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

async function readJsonBody(request: Request, limit: number): Promise<unknown> {
    try {
        return JSON.parse(await readLimitedBody(request, limit)) as unknown;
    } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, "Invalid request body.");
    }
}

async function createSession(env: Env): Promise<string> {
    if (env.APP_SESSION_SECRET.length < 32) {
        throw new Error("APP_SESSION_SECRET must contain at least 32 characters.");
    }

    const expiresAt = Math.floor(Date.now() / 1000) + sessionLifetimeSeconds;
    const nonce = new Uint8Array(24);
    crypto.getRandomValues(nonce);
    const payload = base64UrlEncode(new TextEncoder().encode(`${expiresAt}.${base64UrlEncode(nonce)}`));
    const signature = base64UrlEncode(await signSession(payload, env.APP_SESSION_SECRET));
    return `${payload}.${signature}`;
}

async function passphraseMatches(candidate: string, expected: string): Promise<boolean> {
    const encoder = new TextEncoder();
    const [candidateHash, expectedHash] = await Promise.all([
        crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
        crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    ]);
    const left = new Uint8Array(candidateHash);
    const right = new Uint8Array(expectedHash);
    let difference = 0;
    left.forEach((byte, index) => { difference |= byte ^ right[index]; });
    return difference === 0;
}

async function handleSession(request: Request, env: Env): Promise<Response> {
    if (request.method === "GET") {
        return jsonResponse({ authenticated: await hasValidSession(request, env) });
    }
    if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
    verifySameOrigin(request);

    if (Number(request.headers.get("Content-Length") ?? 0) > 1024) {
        throw new HttpError(413, "Request is too large.");
    }

    let body: unknown;
    try {
        body = JSON.parse(await readLimitedBody(request, 1024)) as unknown;
    } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, "Invalid request body.");
    }
    if (typeof body !== "object" || body === null || !("action" in body)) {
        throw new HttpError(400, "Invalid request body.");
    }

    if (body.action === "logout") {
        return jsonResponse(
            { authenticated: false },
            200,
            { "Set-Cookie": sessionCookie("", 0) }
        );
    }

    const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const { success } = await env.LOGIN_RATE_LIMITER.limit({ key });
    if (!success) throw new HttpError(429, "Too many sign-in attempts. Try again in a minute.");

    if (!("passphrase" in body) || typeof body.passphrase !== "string" || body.passphrase.length > 512) {
        throw new HttpError(401, "Incorrect passphrase.");
    }
    if (env.APP_PASSPHRASE.length < 24) {
        throw new Error("APP_PASSPHRASE must contain at least 24 characters.");
    }
    if (!await passphraseMatches(body.passphrase, env.APP_PASSPHRASE)) {
        throw new HttpError(401, "Incorrect passphrase.");
    }

    return jsonResponse(
        { authenticated: true },
        200,
        { "Set-Cookie": sessionCookie(await createSession(env), sessionLifetimeSeconds) }
    );
}

async function notionRequest<T>(path: string, env: Env, init?: RequestInit): Promise<T> {
    const response = await fetch(`https://api.notion.com/v1${path}`, {
        ...init,
        headers: {
            Authorization: `Bearer ${env.NOTION_API_KEY}`,
            "Notion-Version": notionVersion,
            "Content-Type": "application/json",
            ...init?.headers,
        },
    });

    const body: unknown = await response.json();
    if (!response.ok) {
        const message = typeof body === "object" && body !== null && "message" in body
            ? String(body.message)
            : response.statusText;
        console.error("Notion API request failed:", response.status, message);
        throw new HttpError(
            502,
            "Notion could not complete the request. Check the Worker logs and integration access."
        );
    }
    return body as T;
}

async function getDataSourceId(env: Env): Promise<string> {
    const database = await notionRequest<NotionDatabase>(
        `/databases/${encodeURIComponent(env.NOTION_DATABASE_ID)}`,
        env
    );
    const dataSourceId = database.data_sources?.[0]?.id;
    if (!dataSourceId) {
        throw new HttpError(502, "The Notion integration cannot access a data source for this database.");
    }
    return dataSourceId;
}

async function getDataSource(env: Env): Promise<NotionDataSource> {
    const dataSourceId = await getDataSourceId(env);
    return notionRequest<NotionDataSource>(
        `/data_sources/${encodeURIComponent(dataSourceId)}`,
        env
    );
}

// Best-effort: creates the "Daily Talk Plan" Text property in the Notion
// database when it does not exist yet, so the field works without any manual
// setup in Notion. If the integration cannot update the schema, this fails
// silently and the field simply stays unavailable until the property is
// created manually in Notion (see README).
async function ensureDailyTalkPlanProperty(env: Env): Promise<void> {
    try {
        const dataSource = await getDataSource(env);
        const properties = editableProperties(dataSource);
        if (properties.dailyTalkPlan?.available) return;

        await notionRequest<NotionDataSource>(
            `/data_sources/${encodeURIComponent(dataSource.id)}`,
            env,
            {
                method: "PATCH",
                body: JSON.stringify({
                    properties: {
                        [editableFieldDefinitions.dailyTalkPlan.names[0]]: { rich_text: {} },
                    },
                }),
            }
        );
    } catch (error) {
        console.error("Could not auto-create the Daily Talk Plan property in Notion:", error);
    }
}

async function getRecordsPage(env: Env, cursor?: string): Promise<{ records: ReturnType<typeof toRecord>[]; nextCursor: string | null }> {
    const dataSourceId = await getDataSourceId(env);
    const result = await notionRequest<NotionQueryResult>(
        `/data_sources/${encodeURIComponent(dataSourceId)}/query`,
        env,
        {
            method: "POST",
            body: JSON.stringify({
                page_size: 100,
                ...(cursor ? { start_cursor: cursor } : {}),
            }),
        }
    );
    return {
        records: result.results.filter(page => !page.archived).map(toRecord),
        nextCursor: result.has_more && result.next_cursor ? result.next_cursor : null,
    };
}

async function getRecords(env: Env): Promise<ReturnType<typeof toRecord>[]> {
    const all: ReturnType<typeof toRecord>[] = [];
    let cursor: string | undefined;

    do {
        const { records, nextCursor } = await getRecordsPage(env, cursor);
        all.push(...records);
        cursor = nextCursor ?? undefined;
        if (cursor) await new Promise(resolve => setTimeout(resolve, 350));
    } while (cursor);

    return all;
}

function parseRecordInput(body: unknown, isCreate: boolean): Partial<Record<EditableField, RecordInputValue>> {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new HttpError(400, "Invalid request body.");
    }

    const input = body as Record<string, unknown>;
    const allowedFields = new Set(Object.keys(editableFieldDefinitions));
    if (Object.keys(input).some(key => !allowedFields.has(key))) {
        throw new HttpError(400, "The request includes an unsupported field.");
    }

    const result: Partial<Record<EditableField, RecordInputValue>> = {};
    for (const [field, value] of Object.entries(input) as [EditableField, unknown][]) {
        if (field === "inactive" || field === "flagged") {
            if (typeof value !== "boolean") {
                throw new HttpError(400, `${editableFieldDefinitions[field].label} must be a checkbox value.`);
            }
            result[field] = value;
            continue;
        }

        if (field === "rating1" || field === "rating2" || field === "rating3"
            || field === "rating4" || field === "rating5") {
            if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1_000_000) {
                throw new HttpError(400, `${editableFieldDefinitions[field].label} must be a valid number.`);
            }
            result[field] = value;
            continue;
        }

        if (typeof value !== "string") {
            throw new HttpError(400, `${editableFieldDefinitions[field].label} must be text.`);
        }

        const maxLength = field === "notes" || field === "dailyTalkPlan" ? 5000 : 2000;
        if (value.length > maxLength) {
            throw new HttpError(400, `${editableFieldDefinitions[field].label} is too long.`);
        }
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

function richTextValue(value: string) {
    const characters = Array.from(value);
    const chunks: { text: { content: string } }[] = [];
    for (let index = 0; index < characters.length; index += 2000) {
        chunks.push({ text: { content: characters.slice(index, index + 2000).join("") } });
    }
    return chunks;
}

function notionPropertyValue(field: EditableField, value: RecordInputValue, type: string) {
    if (field === "name") return { title: richTextValue(String(value)) };
    if ((field === "inactive" || field === "flagged") && type === "checkbox") {
        return { checkbox: value };
    }
    if (field === "country" && type === "select") {
        return value ? { select: { name: String(value) } } : { select: null };
    }
    if (field === "country" && type === "rich_text" || field === "notes" || field === "profile" || field === "app" || field === "dailyTalkPlan") {
        return { rich_text: richTextValue(String(value)) };
    }
    return { number: value };
}

function propertiesForUpdate(
    input: Partial<Record<EditableField, RecordInputValue>>,
    dataSource: NotionDataSource,
    currentProperties?: Record<string, NotionProperty>
) {
    const editable = editableProperties(dataSource);
    const properties: Record<string, unknown> = {};

    for (const [field, value] of Object.entries(input) as [EditableField, RecordInputValue][]) {
        const descriptor = editable[field];
        const pageFlagged = field === "flagged"
            ? findProperty(currentProperties ?? {}, ...editableFieldDefinitions.flagged.names)
            : undefined;
        const propertyName = descriptor?.available
            ? descriptor.propertyName
            : pageFlagged?.[0];
        const propertyType = descriptor?.available
            ? descriptor.type
            : pageFlagged?.[1].type;
        if (!propertyName || !propertyType
            || !descriptor?.available && !(field === "flagged" && propertyType === "checkbox")) {
            throw new HttpError(409, `The Notion database does not have a compatible "${editableFieldDefinitions[field].label}" property.`);
        }
        properties[propertyName] = notionPropertyValue(field, value, propertyType);
    }

    return properties;
}

async function createRecord(request: Request, env: Env): Promise<string> {
    verifySameOrigin(request);
    const body = await readJsonBody(request, 32_000);
    const input = parseRecordInput(body, true);
    await ensureDailyTalkPlanProperty(env);
    const dataSource = await getDataSource(env);
    const result = await notionRequest<NotionPage>("/pages", env, {
        method: "POST",
        body: JSON.stringify({
            parent: { data_source_id: dataSource.id },
            properties: propertiesForUpdate(input, dataSource),
        }),
    });
    return result.id;
}

async function updateRecord(
    request: Request,
    pageId: string,
    env: Env
): Promise<void> {
    verifySameOrigin(request);
    if (!/^[\da-f]{8}-([\da-f]{4}-){3}[\da-f]{12}$/i.test(pageId)) {
        throw new HttpError(400, "Invalid Notion page ID.");
    }

    const body = await readJsonBody(request, 32_000);
    const input = parseRecordInput(body, false);
    const page = await notionRequest<NotionPage>(`/pages/${encodeURIComponent(pageId)}`, env);
    await ensureDailyTalkPlanProperty(env);
    const dataSource = await getDataSource(env);
    const pageBelongsToDatabase = page.parent?.database_id === env.NOTION_DATABASE_ID
        || page.parent?.data_source_id === dataSource.id;
    if (!pageBelongsToDatabase) throw new HttpError(404, "Notion page not found in this database.");

    await notionRequest<NotionPage>(`/pages/${encodeURIComponent(pageId)}`, env, {
        method: "PATCH",
        body: JSON.stringify({ properties: propertiesForUpdate(input, dataSource, page.properties) }),
    });
}

async function deleteRecord(
    request: Request,
    pageId: string,
    env: Env
): Promise<void> {
    verifySameOrigin(request);
    if (!/^[\da-f]{8}-([\da-f]{4}-){3}[\da-f]{12}$/i.test(pageId)) {
        throw new HttpError(400, "Invalid Notion page ID.");
    }

    const page = await notionRequest<NotionPage>(`/pages/${encodeURIComponent(pageId)}`, env);
    const dataSource = await getDataSource(env);
    const pageBelongsToDatabase = page.parent?.database_id === env.NOTION_DATABASE_ID
        || page.parent?.data_source_id === dataSource.id;
    if (!pageBelongsToDatabase) throw new HttpError(404, "Notion page not found in this database.");

    // Notion's API has no hard-delete for pages: archiving moves the page to
    // Trash, from where it can be restored for about 30 days. Archived pages
    // are already filtered out of the app's record list.
    await notionRequest<NotionPage>(`/pages/${encodeURIComponent(pageId)}`, env, {
        method: "PATCH",
        body: JSON.stringify({ archived: true, in_trash: true }),
    });
}

async function markAsRead(pageId: string, env: Env): Promise<void> {
    await setNotification(pageId, false, env);
}

async function setNotification(pageId: string, checked: boolean, env: Env): Promise<void> {
    if (!/^[\da-f]{8}-([\da-f]{4}-){3}[\da-f]{12}$/i.test(pageId)) {
        throw new HttpError(400, "Invalid Notion page ID.");
    }

    const page = await notionRequest<NotionPage>(`/pages/${encodeURIComponent(pageId)}`, env);
    const dataSourceId = await getDataSourceId(env);
    const pageBelongsToDatabase = page.parent?.database_id === env.NOTION_DATABASE_ID
        || page.parent?.data_source_id === dataSourceId;
    if (!pageBelongsToDatabase) throw new HttpError(404, "Notion page not found in this database.");

    const notificationProperty = findProperty(page.properties ?? {}, "Notification");
    if (!notificationProperty || notificationProperty[1].type !== "checkbox") {
        throw new HttpError(409, 'The Notion "Notification" checkbox property is missing.');
    }

    await notionRequest<NotionPage>(`/pages/${encodeURIComponent(pageId)}`, env, {
        method: "PATCH",
        body: JSON.stringify({
            properties: {
                [notificationProperty[0]]: { checkbox: checked },
            },
        }),
    });
}

async function markAsPresent(pageId: string, env: Env): Promise<void> {
    if (!/^[\da-f]{8}-([\da-f]{4}-){3}[\da-f]{12}$/i.test(pageId)) {
        throw new HttpError(400, "Invalid Notion page ID.");
    }

    const page = await notionRequest<NotionPage>(`/pages/${encodeURIComponent(pageId)}`, env);
    const dataSource = await getDataSource(env);
    const pageBelongsToDatabase = page.parent?.database_id === env.NOTION_DATABASE_ID
        || page.parent?.data_source_id === dataSource.id;
    if (!pageBelongsToDatabase) throw new HttpError(404, "Notion page not found in this database.");

    const presenceEntry = findProperty(page.properties ?? {}, "Present");
    const [propertyName, property] = presenceEntry ?? [];
    if (!propertyName || !property || property.type !== "checkbox") {
        throw new HttpError(409, 'The Notion "Present" property must be a checkbox.');
    }
    const currentStatus = propertyValue(findProperty(page.properties ?? {}, "Status")?.[1]);
    if (typeof currentStatus !== "string" || normalizedName(currentStatus) !== "absent") {
        throw new HttpError(409, 'This record is no longer marked "Absent". Refresh and try again.');
    }

    const patchPresence = (checked: boolean) => notionRequest<NotionPage>(
        `/pages/${encodeURIComponent(pageId)}`,
        env,
        {
            method: "PATCH",
            body: JSON.stringify({
                properties: {
                    [propertyName]: { checkbox: checked },
                },
            }),
        }
    );

    if (property.checkbox) await patchPresence(false);
    await patchPresence(true);
}

function notificationQueue(env: Env): DurableObjectStub {
    const id = env.NOTIFICATION_QUEUE.idFromName("global-notification-review");
    return env.NOTIFICATION_QUEUE.get(id);
}

async function queueRequest<T>(
    env: Env,
    path: string,
    init?: RequestInit
): Promise<T> {
    const response = await notificationQueue(env).fetch(`https://notification-queue${path}`, init);
    const result = await response.json() as T & { error?: string };
    if (!response.ok) {
        throw new HttpError(response.status, result.error ?? "Notification queue request failed.");
    }
    return result;
}

async function handleWebhookNotification(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
    if (!env.WEBHOOK_SECRET || env.WEBHOOK_SECRET.length < 32) {
        throw new HttpError(503, "Webhook is not configured.");
    }
    const authorization = request.headers.get("Authorization") ?? "";
    const suppliedSecret = authorization.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : "";
    if (!await passphraseMatches(suppliedSecret, env.WEBHOOK_SECRET)) {
        throw new HttpError(401, "Invalid webhook credential.");
    }

    const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    let body: unknown;
    if (contentType === "application/x-www-form-urlencoded") {
        const form = new URLSearchParams(await readLimitedBody(request, 4096));
        body = { app: form.get("app"), title: form.get("title") };
    } else {
        body = await readJsonBody(request, 4096);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new HttpError(400, "Invalid notification payload.");
    }
    const payload = body as Record<string, unknown>;
    if (typeof payload.app !== "string" || payload.app.trim().length === 0 || payload.app.length > 100) {
        throw new HttpError(400, "App must be a non-empty label of at most 100 characters.");
    }
    if (typeof payload.title !== "string" || payload.title.length > 500) {
        throw new HttpError(400, "Title must be text of at most 500 characters.");
    }

    const app = payload.app.trim();
    const title = payload.title.trim();
    const activeRecords = (await getRecords(env)).filter(record => !record.inactive);
    const appRecords = activeRecords.filter(record => normalizedName(record.app) === normalizedName(app));
    const candidates = findNameMatches(appRecords, title);

    if (candidates.length === 1) {
        await setNotification(candidates[0].id, true, env);
        return jsonResponse({ result: "matched", matched: 1 });
    }

    if (candidates.length === 0) {
        return jsonResponse({ result: "ignored", matched: 0 });
    }

    const candidateIds = candidates.map(record => record.id);
    await queueRequest<{ id: string }>(env, "/enqueue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            app,
            title,
            receivedAt: new Date().toISOString(),
            candidateIds,
        }),
    });

    return jsonResponse({ result: "ambiguous", candidateCount: candidateIds.length }, 202);
}


async function handleApi(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/webhook/notification") {
        return handleWebhookNotification(request, env);
    }

    if (url.pathname === "/api/session") return handleSession(request, env);


    if (!await hasValidSession(request, env)) {
        throw new HttpError(401, "Sign in to access the private app.");
    }

    if (url.pathname === "/api/records" && request.method === "GET") {
        const cursor = url.searchParams.get("cursor") ?? undefined;
        const { records, nextCursor } = await getRecordsPage(env, cursor);
        return jsonResponse({ records, nextCursor });
    }
    if (url.pathname === "/api/schema" && request.method === "GET") {
        await ensureDailyTalkPlanProperty(env);
        const dataSource = await getDataSource(env);
        return jsonResponse({ fields: editableProperties(dataSource) });
    }
    if (url.pathname === "/api/notifications/pending" && request.method === "GET") {
        return jsonResponse(await queueRequest(env, "/pending"));
    }
    if (url.pathname === "/api/notifications/pending" && request.method === "DELETE") {
        verifySameOrigin(request);
        return jsonResponse(await queueRequest(env, "/pending", { method: "DELETE" }));
    }
    if (url.pathname === "/api/records" && request.method === "POST") {
        return jsonResponse({ id: await createRecord(request, env) }, 201);
    }

    const markRead = /^\/api\/records\/([^/]+)\/read$/.exec(url.pathname);
    if (markRead && request.method === "PATCH") {
        verifySameOrigin(request);
        await markAsRead(decodeURIComponent(markRead[1]), env);
        return jsonResponse({ updated: true });
    }

    const markPresent = /^\/api\/records\/([^/]+)\/presence$/.exec(url.pathname);
    if (markPresent && request.method === "PATCH") {
        verifySameOrigin(request);
        await markAsPresent(decodeURIComponent(markPresent[1]), env);
        return jsonResponse({ updated: true });
    }

    const resolveNotification = /^\/api\/notifications\/pending\/([^/]+)\/resolve$/.exec(url.pathname);
    if (resolveNotification && request.method === "POST") {
        verifySameOrigin(request);
        const body = await readJsonBody(request, 1024);
        if (typeof body !== "object" || body === null || Array.isArray(body)
            || !("recordId" in body) || typeof body.recordId !== "string") {
            throw new HttpError(400, "A recordId is required.");
        }
        const notificationId = decodeURIComponent(resolveNotification[1]);
        const queued = await queueRequest<{ notification: PendingNotification }>(
            env,
            `/pending/${encodeURIComponent(notificationId)}`
        );
        const record = (await getRecords(env)).find(record => record.id === body.recordId && !record.inactive);
        if (!record) throw new HttpError(404, "Choose an active record from the Notion database.");
        await setNotification(record.id, true, env);
        await queueRequest(env, `/pending/${encodeURIComponent(queued.notification.id)}`, {
            method: "DELETE",
        });
        return jsonResponse({ updated: true });
    }

    const update = /^\/api\/records\/([^/]+)$/.exec(url.pathname);
    if (update && request.method === "PATCH") {
        await updateRecord(request, decodeURIComponent(update[1]), env);
        return jsonResponse({ updated: true });
    }
    if (update && request.method === "DELETE") {
        await deleteRecord(request, decodeURIComponent(update[1]), env);
        return jsonResponse({ deleted: true });
    }

    throw new HttpError(404, "API endpoint not found.");
}

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname.startsWith("/api/")) {
            try {
                return await handleApi(request, env);
            } catch (error) {
                if (error instanceof HttpError) return jsonResponse({ error: error.message }, error.status);
                console.error("Application request failed:", error);
                return jsonResponse({ error: "The request could not be completed." }, 500);
            }
        }

        const response = await env.ASSETS.fetch(request);
        if (url.pathname === "/" || url.pathname.endsWith(".html")) {
            const headers = new Headers(response.headers);
            headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
            return new Response(response.body, {
                status: response.status,
                statusText: response.statusText,
                headers,
            });
        }
        return response;
    },
};
