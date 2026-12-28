/**
 * Secure P2P signaling gateway..
 *
 * Files never pass through this Worker. It authenticates room creation and
 * WebSocket signaling, then relays only offer/answer/ICE metadata.
 */

interface Env {
  ROOMS: DurableObjectNamespace;
  RATE_LIMITER: DurableObjectNamespace;
  APP_ORIGINS?: string;
  TURNSTILE_SECRET_KEY?: string;
}

interface DurableObjectStateLike {
  storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put<T = unknown>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    deleteAll(): Promise<void>;
    setAlarm(scheduledTime: number): Promise<void>;
    deleteAlarm(): Promise<void>;
    sql: {
      exec(query: string, ...bindings: (string | number | null)[]): {
        toArray(): Record<string, unknown>[];
      };
    };
  };
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

const ROOM_TTL_MS = 15 * 60 * 1000;
const ROOM_CODE_LENGTH = 12;
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_RE = /^[A-HJ-NP-Z2-9]{12}$/;
const MAX_REQUEST_BYTES = 8 * 1024;
const MAX_SIGNAL_BYTES = 128 * 1024;
const MAX_SIGNAL_MESSAGES_PER_MINUTE = 300;

type PeerRole = "sender" | "receiver";

interface RoomRecord {
  senderTokenHash: string;
  receiverTokenHash: string;
  expiresAt: number;
  createdAt: number;
}

interface PeerConnection {
  role: PeerRole | null;
  authTimer: ReturnType<typeof setTimeout>;
  windowStartedAt: number;
  messageCount: number;
  authenticating: boolean;
}

function getAllowedOrigins(env: Env): Set<string> {
  const values = (env.APP_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const origins = new Set<string>();

  for (const value of values) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol === "https:" || parsed.hostname === "localhost") {
        origins.add(parsed.origin);
      }
    } catch {
      // Invalid configured origins are ignored. An empty set fails closed.
    }
  }

  return origins;
}

function requestOrigin(request: Request, env: Env): string | null {
  const raw = request.headers.get("Origin");
  if (!raw || raw === "null") return null;

  try {
    const parsed = new URL(raw);
    if (parsed.origin !== raw) return null;
    return getAllowedOrigins(env).has(parsed.origin) ? parsed.origin : null;
  } catch {
    return null;
  }
}

function baseHeaders(): Headers {
  return new Headers({
    "Cache-Control": "no-store, max-age=0",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
}

function corsHeaders(origin: string): Headers {
  const headers = baseHeaders();
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Max-Age", "600");
  headers.set("Vary", "Origin");
  return headers;
}

function json(data: unknown, status: number, origin: string): Response {
  const headers = corsHeaders(origin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status, headers });
}

function textResponse(body: string, status: number, origin?: string | null): Response {
  const headers = origin ? corsHeaders(origin) : baseHeaders();
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response(body, { status, headers });
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

function randomRoomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(ROOM_CODE_LENGTH));
  let code = "";
  for (const byte of bytes) {
    code += ROOM_CODE_ALPHABET[byte & 31];
  }
  return code;
}

function randomToken(byteLength = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function readRequestTextLimited(request: Request, maxBytes: number): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      totalBytes += result.value.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch { /* */ }
        throw new Error("Request body is too large.");
      }
      chunks.push(result.value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* */ }
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new Error("Request body must be valid UTF-8.");
  }
}

async function checkRateLimit(
  env: Env,
  request: Request,
  scope: string,
  limit: number,
  windowMs: number,
  identityOverride?: string
): Promise<{ allowed: boolean; retryAfter: number }> {
  const ip = identityOverride || request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await sha256Hex(scope + ":" + ip);
  const id = env.RATE_LIMITER.idFromName("global");
  const limiter = env.RATE_LIMITER.get(id);
  const response = await limiter.fetch("https://rate-limit.internal/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, limit, windowMs }),
  });

  if (!response.ok) return { allowed: false, retryAfter: 60 };
  return (await response.json()) as { allowed: boolean; retryAfter: number };
}

async function verifyTurnstile(
  env: Env,
  token: string,
  origin: string,
  remoteIp: string | null
): Promise<boolean> {
  if (!env.TURNSTILE_SECRET_KEY || !token || token.length > 2048) return false;

  const form = new URLSearchParams();
  form.set("secret", env.TURNSTILE_SECRET_KEY);
  form.set("response", token);
  form.set("idempotency_key", crypto.randomUUID());
  if (remoteIp) form.set("remoteip", remoteIp);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form,
      signal: controller.signal,
    });
    if (!response.ok) return false;

    const result = (await response.json()) as {
      success?: boolean;
      hostname?: string;
      action?: string;
    };

    return (
      result.success === true &&
      result.hostname === new URL(origin).hostname &&
      result.action === "create_room"
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function createRoom(request: Request, env: Env, origin: string): Promise<Response> {
  const contentType = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return json({ error: "Unsupported content type." }, 415, origin);
  }

  const declaredLength = Number(request.headers.get("Content-Length") || "0");
  if (declaredLength > MAX_REQUEST_BYTES) {
    return json({ error: "Request is too large." }, 413, origin);
  }

  let bodyText: string;
  try {
    bodyText = await readRequestTextLimited(request, MAX_REQUEST_BYTES);
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === "Request body is too large.";
    return json(
      { error: tooLarge ? "Request is too large." : "Invalid request body." },
      tooLarge ? 413 : 400,
      origin
    );
  }

  let body: { turnstileToken?: unknown };
  try {
    body = JSON.parse(bodyText) as { turnstileToken?: unknown };
  } catch {
    return json({ error: "Invalid request body." }, 400, origin);
  }

  if (typeof body.turnstileToken !== "string" || !body.turnstileToken.trim()) {
    return json({ error: "Complete the security check and try again." }, 400, origin);
  }

  const globalRate = await checkRateLimit(env, request, "create-global", 500, 10 * 60 * 1000, "all");
  if (!globalRate.allowed) {
    const response = json({ error: "Room creation is temporarily busy. Please try again shortly." }, 429, origin);
    response.headers.set("Retry-After", String(globalRate.retryAfter));
    return response;
  }

  const rate = await checkRateLimit(env, request, "create", 5, 10 * 60 * 1000);
  if (!rate.allowed) {
    const response = json({ error: "Too many rooms created. Try again shortly." }, 429, origin);
    response.headers.set("Retry-After", String(rate.retryAfter));
    return response;
  }

  const ip = request.headers.get("CF-Connecting-IP");
  const verified = await verifyTurnstile(env, body.turnstileToken, origin, ip);
  if (!verified) {
    return json({ error: "The security check expired or could not be verified. Please try again." }, 403, origin);
  }

  if (!env.ROOMS || !env.RATE_LIMITER) {
    return json({ error: "Room service is not configured." }, 503, origin);
  }

  const now = Date.now();
  const expiresAt = now + ROOM_TTL_MS;
  const senderToken = randomToken(32);
  const senderTokenHash = await sha256Hex(senderToken);

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomRoomCode();
    const receiverTokenHash = await sha256Hex(code);
    const id = env.ROOMS.idFromName(code);
    const room = env.ROOMS.get(id);

    const response = await room.fetch("https://room.internal/internal/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ senderTokenHash, receiverTokenHash, expiresAt, createdAt: now }),
    });

    if (response.status === 409) continue;
    if (!response.ok) {
      return json({ error: "Could not create a room. Please try again." }, 503, origin);
    }

    return json({ code, senderToken, expiresAt, serverNow: Date.now() }, 201, origin);
  }

  return json({ error: "Could not reserve a room. Please try again." }, 503, origin);
}

export class RateLimiterDO {
  private state: DurableObjectStateLike;
  private ready: Promise<void>;

  constructor(state: DurableObjectStateLike, _env: Env) {
    this.state = state;
    this.ready = this.state.blockConcurrencyWhile(async () => {
      this.state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL)"
      );
      this.state.storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_rate_limits_window_start ON rate_limits(window_start)"
      );
    });
  }

  async fetch(request: Request): Promise<Response> {
    await this.ready;
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    let body: { key?: unknown; limit?: unknown; windowMs?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    if (
      typeof body.key !== "string" ||
      body.key.length !== 64 ||
      typeof body.limit !== "number" ||
      typeof body.windowMs !== "number"
    ) {
      return new Response("Bad request", { status: 400 });
    }

    const limit = Math.max(1, Math.min(10_000, Math.floor(body.limit)));
    const windowMs = Math.max(1000, Math.min(60 * 60 * 1000, Math.floor(body.windowMs)));
    const now = Date.now();
    const rows = this.state.storage.sql.exec(
      "SELECT window_start, count FROM rate_limits WHERE key = ?",
      body.key
    ).toArray() as Array<{ window_start: number; count: number }>;
    const row = rows[0];

    if (!row || now - row.window_start >= windowMs) {
      this.state.storage.sql.exec(
        "INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = 1",
        body.key,
        now
      );
      this.state.storage.sql.exec(
        "DELETE FROM rate_limits WHERE window_start < ?",
        now - 24 * 60 * 60 * 1000
      );
      return Response.json({ allowed: true, retryAfter: 0 });
    }

    if (row.count >= limit) {
      return Response.json({
        allowed: false,
        retryAfter: Math.max(1, Math.ceil((row.window_start + windowMs - now) / 1000)),
      });
    }

    this.state.storage.sql.exec(
      "UPDATE rate_limits SET count = count + 1 WHERE key = ?",
      body.key
    );
    return Response.json({ allowed: true, retryAfter: 0 });
  }
}

export class RoomDO {
  private state: DurableObjectStateLike;
  private connections = new Map<WebSocket, PeerConnection>();
  private pendingRoles = new Set<PeerRole>();
  private roomRecord: RoomRecord | null = null;

  constructor(state: DurableObjectStateLike, _env: Env) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/internal/create" && request.method === "POST") {
      return this.initializeRoom(request);
    }

    if (url.pathname !== "/ws" || request.method !== "GET") {
      return new Response("Not found", { status: 404 });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const record = await this.state.storage.get<RoomRecord>("room");
    if (!record) return new Response("Room not found", { status: 404 });
    if (record.expiresAt <= Date.now()) {
      await this.expireRoom();
      return new Response("Room expired", { status: 410 });
    }

    this.roomRecord = record;

    const pair = new WebSocketPair();
    const pairValues = Object.values(pair) as [WebSocket, WebSocket];
    const client = pairValues[0];
    const server = pairValues[1];
    server.accept();

    const connection: PeerConnection = {
      role: null,
      authTimer: setTimeout(() => {
        try { server.close(4401, "Authentication required"); } catch { /* */ }
      }, 10_000),
      windowStartedAt: Date.now(),
      messageCount: 0,
      authenticating: false,
    };

    this.connections.set(server, connection);
    server.addEventListener("message", (event) => {
      void this.handleMessage(server, event.data, connection);
    });
    server.addEventListener("close", () => this.removeConnection(server));
    server.addEventListener("error", () => this.removeConnection(server));

    return new Response(null, { status: 101, webSocket: client });
  }

  private async initializeRoom(request: Request): Promise<Response> {
    let body: Partial<RoomRecord>;
    try {
      body = (await request.json()) as Partial<RoomRecord>;
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    if (
      typeof body.senderTokenHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(body.senderTokenHash) ||
      typeof body.receiverTokenHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(body.receiverTokenHash) ||
      typeof body.expiresAt !== "number" ||
      typeof body.createdAt !== "number" ||
      body.expiresAt <= Date.now() ||
      body.expiresAt - body.createdAt > ROOM_TTL_MS + 1000
    ) {
      return new Response("Bad room data", { status: 400 });
    }

    const existing = await this.state.storage.get<RoomRecord>("room");
    if (existing && existing.expiresAt > Date.now()) {
      return new Response("Room already exists", { status: 409 });
    }

    if (existing) await this.expireRoom();

    this.roomRecord = {
      senderTokenHash: body.senderTokenHash,
      receiverTokenHash: body.receiverTokenHash,
      expiresAt: body.expiresAt,
      createdAt: body.createdAt,
    };
    await this.state.storage.put("room", this.roomRecord);
    await this.state.storage.setAlarm(body.expiresAt);
    return new Response("Created", { status: 201 });
  }

  private async handleMessage(
    socket: WebSocket,
    data: string | ArrayBuffer,
    connection: PeerConnection
  ): Promise<void> {
    if (typeof data !== "string" || data.length > MAX_SIGNAL_BYTES) {
      try { socket.close(4400, "Invalid message"); } catch { /* */ }
      return;
    }
    if (new TextEncoder().encode(data).byteLength > MAX_SIGNAL_BYTES) {
      try { socket.close(4400, "Invalid message"); } catch { /* */ }
      return;
    }

    const record = this.roomRecord;
    if (!record || record.expiresAt <= Date.now()) {
      this.sendError(socket, "Room expired or unavailable.");
      try { socket.close(4404, "Room unavailable"); } catch { /* */ }
      return;
    }

    if (connection.role !== null) {
      const now = Date.now();
      if (now - connection.windowStartedAt >= 60_000) {
        connection.windowStartedAt = now;
        connection.messageCount = 0;
      }
      connection.messageCount++;
      if (connection.messageCount > MAX_SIGNAL_MESSAGES_PER_MINUTE) {
        try { socket.close(4429, "Signaling rate limit exceeded"); } catch { /* */ }
        return;
      }
    }

    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(data) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid message");
      message = parsed as Record<string, unknown>;
    } catch {
      try { socket.close(4400, "Invalid message"); } catch { /* */ }
      return;
    }

    if (connection.role === null) {
      if (connection.authenticating || message.type !== "join") {
        try { socket.close(4401, "Authentication required"); } catch { /* */ }
        return;
      }
      connection.authenticating = true;

      const role = message.role;
      const token = message.token;
      if (
        (role !== "sender" && role !== "receiver") ||
        typeof token !== "string" ||
        token.length < 12 ||
        token.length > 128
      ) {
        this.sendError(socket, "Invalid room invitation.");
        try { socket.close(4403, "Invalid invitation"); } catch { /* */ }
        return;
      }

      const occupied = this.pendingRoles.has(role) || Array.from(this.connections.entries()).some(
        ([otherSocket, otherConnection]) =>
          otherSocket !== socket &&
          otherConnection.role === role &&
          otherSocket.readyState === WebSocket.OPEN
      );
      if (occupied) {
        this.sendError(socket, "A device is already connected in this role.");
        try { socket.close(4409, "Role already connected"); } catch { /* */ }
        return;
      }

      // Reserve the role before the asynchronous hash comparison so two
      // concurrent WebSocket handshakes cannot both claim the same seat.
      this.pendingRoles.add(role);
      const expectedHash = role === "sender" ? record.senderTokenHash : record.receiverTokenHash;
      const suppliedHash = await sha256Hex(token);
      if (!constantTimeEqual(suppliedHash, expectedHash)) {
        this.pendingRoles.delete(role);
        this.sendError(socket, "This room code is invalid or has expired.");
        try { socket.close(4403, "Invalid invitation"); } catch { /* */ }
        return;
      }

      clearTimeout(connection.authTimer);
      connection.role = role;
      connection.authenticating = false;
      this.pendingRoles.delete(role);

      const peers = this.connectedPeerCount();
      socket.send(JSON.stringify({
        type: "joined",
        room: "active",
        peers,
        expiresAt: record.expiresAt,
        serverNow: Date.now(),
      }));

      for (const [otherSocket, otherConnection] of this.connections) {
        if (otherSocket !== socket && otherConnection.role !== null && otherSocket.readyState === WebSocket.OPEN) {
          try {
            otherSocket.send(JSON.stringify({
              type: "peer-joined",
              from: role,
              peers,
              expiresAt: record.expiresAt,
              serverNow: Date.now(),
            }));
          } catch { /* */ }
        }
      }
      return;
    }

    const type = message.type;
    const role = connection.role;
    const isAllowedType =
      (type === "offer" && role === "sender") ||
      (type === "answer" && role === "receiver") ||
      type === "ice";

    if (!isAllowedType) {
      try { socket.close(4403, "Message not allowed"); } catch { /* */ }
      return;
    }

    const payload = message.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      try { socket.close(4400, "Invalid signaling payload"); } catch { /* */ }
      return;
    }

    const payloadRecord = payload as Record<string, unknown>;
    if (type === "offer" || type === "answer") {
      const expectedType = type;
      if (
        payloadRecord.type !== expectedType ||
        typeof payloadRecord.sdp !== "string" ||
        payloadRecord.sdp.length > 96 * 1024
      ) {
        try { socket.close(4400, "Invalid session description"); } catch { /* */ }
        return;
      }
    } else {
      if (
        typeof payloadRecord.candidate !== "string" ||
        payloadRecord.candidate.length > 8192 ||
        (payloadRecord.sdpMid !== undefined &&
          payloadRecord.sdpMid !== null &&
          (typeof payloadRecord.sdpMid !== "string" || payloadRecord.sdpMid.length > 64)) ||
        (payloadRecord.sdpMLineIndex !== undefined &&
          payloadRecord.sdpMLineIndex !== null &&
          (typeof payloadRecord.sdpMLineIndex !== "number" ||
            !Number.isInteger(payloadRecord.sdpMLineIndex) ||
            payloadRecord.sdpMLineIndex < 0 ||
            payloadRecord.sdpMLineIndex > 64)) ||
        (payloadRecord.usernameFragment !== undefined &&
          (typeof payloadRecord.usernameFragment !== "string" || payloadRecord.usernameFragment.length > 256))
      ) {
        try { socket.close(4400, "Invalid ICE candidate"); } catch { /* */ }
        return;
      }
    }

    const safePayload = type === "ice"
      ? {
          candidate: payloadRecord.candidate,
          ...(typeof payloadRecord.sdpMid === "string" ? { sdpMid: payloadRecord.sdpMid } : {}),
          ...(typeof payloadRecord.sdpMLineIndex === "number" ? { sdpMLineIndex: payloadRecord.sdpMLineIndex } : {}),
          ...(typeof payloadRecord.usernameFragment === "string" ? { usernameFragment: payloadRecord.usernameFragment } : {}),
        }
      : { type, sdp: payloadRecord.sdp };

    for (const [otherSocket, otherConnection] of this.connections) {
      if (
        otherSocket !== socket &&
        otherConnection.role !== null &&
        otherSocket.readyState === WebSocket.OPEN
      ) {
        try {
          otherSocket.send(JSON.stringify({ type, from: role, payload: safePayload }));
        } catch { /* */ }
      }
    }
  }

  private connectedPeerCount(): number {
    let count = 0;
    for (const [socket, connection] of this.connections) {
      if (connection.role !== null && socket.readyState === WebSocket.OPEN) count++;
    }
    return count;
  }

  private sendError(socket: WebSocket, message: string): void {
    try {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "error", payload: message }));
      }
    } catch { /* */ }
  }

  private removeConnection(socket: WebSocket): void {
    const connection = this.connections.get(socket);
    if (!connection) return;
    clearTimeout(connection.authTimer);
    this.connections.delete(socket);

    if (connection.role === "sender") {
      // The room invite is invalidated as soon as its owner leaves.
      void this.expireRoom().catch(() => { /* best effort; expiry alarm remains */ });
      return;
    }

    if (connection.role === "receiver") {
      for (const [otherSocket, otherConnection] of this.connections) {
        if (otherConnection.role !== null && otherSocket.readyState === WebSocket.OPEN) {
          try {
            otherSocket.send(JSON.stringify({
              type: "peer-left",
              from: connection.role,
              peers: this.connectedPeerCount(),
            }));
          } catch { /* */ }
        }
      }
    }
  }

  private async expireRoom(): Promise<void> {
    for (const [socket, connection] of this.connections) {
      clearTimeout(connection.authTimer);
      try { socket.close(4000, "Room expired"); } catch { /* */ }
    }
    this.connections.clear();
    this.roomRecord = null;
    await this.state.storage.deleteAlarm();
    await this.state.storage.deleteAll();
  }

  async alarm(): Promise<void> {
    await this.expireRoom();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = requestOrigin(request, env);

    if (!origin) {
      return textResponse("Forbidden", 403);
    }

    if (url.pathname === "/api/rooms" && request.method === "OPTIONS") {
      const requestedMethod = request.headers.get("Access-Control-Request-Method");
      if (requestedMethod !== "POST") return json({ error: "Method not allowed." }, 405, origin);
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === "/api/rooms") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed." }, 405, origin);
      }
      return createRoom(request, env, origin);
    }

    if (url.pathname === "/ws") {
      if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return textResponse("Expected WebSocket", 426, origin);
      }

      const code = url.searchParams.get("room") || "";
      if (!ROOM_CODE_RE.test(code)) {
        return textResponse("Room not found", 404, origin);
      }

      const globalRate = await checkRateLimit(env, request, "join-global", 6000, 60_000, "all");
      if (!globalRate.allowed) {
        const response = textResponse("The room service is busy. Try again shortly.", 429, origin);
        response.headers.set("Retry-After", String(globalRate.retryAfter));
        return response;
      }

      const rate = await checkRateLimit(env, request, "join", 20, 60_000);
      if (!rate.allowed) {
        const response = textResponse("Too many attempts. Try again shortly.", 429, origin);
        response.headers.set("Retry-After", String(rate.retryAfter));
        return response;
      }

      const id = env.ROOMS.idFromName(code);
      const room = env.ROOMS.get(id);
      return room.fetch(request);
    }

    return json({ error: "Not found." }, 404, origin);
  },
};
