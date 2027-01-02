export type RoomState =
  | "idle"
  | "creating"
  | "waiting"
  | "connecting"
  | "transfer"
  | "complete"
  | "error";

export interface FileProgress {
  name: string;
  size: number;
  progress: number; // 0–1
  status: "queued" | "transferring" | "done" | "error";
}

export interface SignalingMessage {
  type: "join" | "offer" | "answer" | "ice" | "leave" | "error";
  room?: string;
  from?: string;
  payload?: RTCSessionDescriptionInit | RTCIceCandidateInit | string;
}

// Localhost is a development-only fallback. Production and preview deployments
// must explicitly configure the Cloudflare Worker URL; never probe device loopback.
export const SIGNALING_URL =
  process.env.NEXT_PUBLIC_SIGNALING_URL?.trim() ||
  (process.env.NODE_ENV === "development" ? "ws://localhost:8787" : "");

export const ROOM_CODE_LENGTH = 24;
// New rooms use 24 characters. Accept 12-character legacy rooms while their 15-minute TTL drains after deployment.
export const ROOM_CODE_PATTERN = /^(?:[A-HJ-NP-Z2-9]{24}|[A-HJ-NP-Z2-9]{12})$/;
