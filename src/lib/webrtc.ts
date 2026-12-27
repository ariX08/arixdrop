/**
 * WebRTC helpers for pigeon — tuned for fast connect.
 */

// Keep ICE server list short: each TURN URL adds gathering delay.
const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
  {
    urls: [
      "turn:openrelay.metered.ca:80",
      "turn:openrelay.metered.ca:443?transport=tcp",
    ],
    username: "openrelayproject",
    credential: "openrelayproject",
  },
];

export function createPeerConnection(
  onIceCandidate: (c: RTCIceCandidate | null) => void,
  onConnectionState?: (state: RTCPeerConnectionState) => void
): RTCPeerConnection {
  const pc = new RTCPeerConnection({
    iceServers: ICE_SERVERS,
    // 0 = don't pre-gather; trickle ICE as candidates appear (faster first connect)
    iceCandidatePoolSize: 0,
    iceTransportPolicy: "all",
    bundlePolicy: "max-bundle",
    rtcpMuxPolicy: "require",
  });

  pc.onicecandidate = (ev) => {
    onIceCandidate(ev.candidate);
  };

  pc.onconnectionstatechange = () => {
    onConnectionState?.(pc.connectionState);
  };

  return pc;
}

export function createDataChannel(
  pc: RTCPeerConnection,
  label = "pigeon"
): RTCDataChannel {
  const channel = pc.createDataChannel(label, { ordered: true });
  channel.binaryType = "arraybuffer";
  try {
    // Resume before the queue empties. Keep this below BUFFER_HIGH so the
    // sender can refill the queue without periodic polling.
    channel.bufferedAmountLowThreshold = BUFFER_LOW;
  } catch {
    /* */
  }
  return channel;
}

export function generateRoomCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const CHUNK_SIZE = 256 * 1024;

// Keep enough data queued to cover typical LAN/WAN bandwidth-delay products,
// while reserving headroom below browser DataChannel buffering limits.
export const BUFFER_HIGH = 12 * 1024 * 1024;
export const BUFFER_LOW = 8 * 1024 * 1024;
