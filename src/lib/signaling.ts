import { ROOM_CODE_PATTERN, SIGNALING_URL } from "./types";

export interface RoomCreated {
  code: string;
  senderToken: string;
  expiresAt: number;
  serverNow: number;
}

export type SignalingEvent =
  | { type: "joined"; room: string; peers: number; expiresAt: number; serverNow: number }
  | { type: "peer-joined"; from: string; peers?: number; expiresAt?: number; serverNow?: number }
  | { type: "peer-left"; from: string; peers?: number }
  | { type: "offer"; from: string; payload: RTCSessionDescriptionInit }
  | { type: "answer"; from: string; payload: RTCSessionDescriptionInit }
  | { type: "ice"; from: string; payload: RTCIceCandidateInit }
  | { type: "error"; payload: string }
  | { type: "open" }
  | { type: "close" }
  | { type: "socket-error"; message: string };

function configuredUrl(): URL {
  const configured = SIGNALING_URL.trim();
  if (!configured) {
    throw new Error("Signaling server is not configured. Set NEXT_PUBLIC_SIGNALING_URL to your Cloudflare Worker URL.");
  }

  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error("Invalid signaling URL. Use your Cloudflare Worker URL.");
  }

  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname);

  if (process.env.NODE_ENV === "production" && isLoopback) {
    throw new Error("The signaling server is not configured for this site.");
  }

  if (parsed.protocol !== "wss:" && !(process.env.NODE_ENV === "development" && parsed.protocol === "ws:")) {
    throw new Error("The signaling server must use a secure connection.");
  }
  return parsed;
}

function baseWsUrl(): string {
  const base = configuredUrl().toString().replace(/\/+$/, "");
  return base.endsWith("/ws") ? base : base + "/ws";
}

function apiUrl(): string {
  const parsed = configuredUrl();
  parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
  parsed.pathname = "/api/rooms";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export async function createRoom(turnstileToken: string): Promise<RoomCreated> {
  if (!turnstileToken) throw new Error("Complete the security check to create a room.");

  let response: Response;
  try {
    response = await fetch(apiUrl(), {
      method: "POST",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnstileToken }),
    });
  } catch {
    throw new Error("Could not reach the room service. Please try again.");
  }

  let result: Partial<RoomCreated> & { error?: string };
  try {
    result = (await response.json()) as typeof result;
  } catch {
    throw new Error("The room service returned an invalid response.");
  }

  if (!response.ok) throw new Error(result.error || "Could not create a room. Please try again.");
  if (
    typeof result.code !== "string" ||
    !ROOM_CODE_PATTERN.test(result.code) ||
    typeof result.senderToken !== "string" ||
    result.senderToken.length < 32 ||
    typeof result.expiresAt !== "number" ||
    typeof result.serverNow !== "number"
  ) {
    throw new Error("The room service returned incomplete room details.");
  }
  return result as RoomCreated;
}

export class SignalingClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<(ev: SignalingEvent) => void>();

  on(fn: (ev: SignalingEvent) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(ev: SignalingEvent) {
    this.listeners.forEach((fn) => fn(ev));
  }

  connect(room: string, role: "sender" | "receiver", token: string): Promise<void> {
    const code = room.toUpperCase();
    if (!ROOM_CODE_PATTERN.test(code) || !token || token.length > 128) {
      return Promise.reject(new Error("This room invitation is invalid or has expired."));
    }

    return new Promise((resolve, reject) => {
      if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
        reject(new Error("A room connection is already active."));
        return;
      }

      const socket = new WebSocket(baseWsUrl() + "?room=" + encodeURIComponent(code));
      this.ws = socket;
      let settled = false;
      const timeout = setTimeout(() => {
        try { socket.close(); } catch { /* */ }
        finish(new Error("The room took too long to respond. Check the invitation and try again."));
      }, 15_000);

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };

      socket.onopen = () => {
        this.emit({ type: "open" });
        try {
          socket.send(JSON.stringify({ type: "join", role, token }));
        } catch {
          finish(new Error("Could not authenticate with the room service."));
        }
      };

      socket.onerror = () => {
        this.emit({ type: "socket-error", message: "Could not reach the room service." });
        finish(new Error("Could not reach the room service."));
      };

      socket.onclose = () => {
        this.emit({ type: "close" });
        if (this.ws === socket) this.ws = null;
        finish(new Error("This room is unavailable or the invitation has expired."));
      };

      socket.onmessage = (event) => {
        let message: SignalingEvent;
        try {
          message = JSON.parse(String(event.data)) as SignalingEvent;
        } catch {
          try { socket.close(); } catch { /* */ }
          finish(new Error("The room service sent an invalid response."));
          return;
        }

        this.emit(message);
        if (message.type === "joined") finish();
        else if (message.type === "error") {
          try { socket.close(); } catch { /* */ }
          finish(new Error(String(message.payload || "This room is unavailable.")));
        }
      };
    });
  }

  send(msg: Record<string, unknown>) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Not connected to the room service.");
    }
    this.ws.send(JSON.stringify(msg));
  }

  sendOffer(payload: RTCSessionDescriptionInit) {
    this.send({ type: "offer", payload });
  }

  sendAnswer(payload: RTCSessionDescriptionInit) {
    this.send({ type: "answer", payload });
  }

  sendIce(payload: RTCIceCandidateInit) {
    this.send({ type: "ice", payload });
  }

  close() {
    this.ws?.close();
    this.ws = null;
  }
}
