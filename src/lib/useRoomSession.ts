"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FileProgress, RoomState } from "@/lib/types";
import {
  BUFFER_HIGH,
  CHUNK_SIZE,
  createDataChannel,
  createPeerConnection,
} from "@/lib/webrtc";
import { createRoom, SignalingClient } from "@/lib/signaling";
import { ROOM_CODE_PATTERN } from "@/lib/types";

interface WritableFileStreamLike {
  write(data: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort?: () => Promise<void>;
}

interface OpfsFileHandleLike {
  createWritable(): Promise<WritableFileStreamLike>;
  getFile(): Promise<File>;
  remove?: () => Promise<void>;
}

interface OpfsDirectoryHandleLike {
  getFileHandle(name: string, options: { create: true }): Promise<OpfsFileHandleLike>;
  removeEntry?: (name: string) => Promise<void>;
}

const RECEIVE_PAUSE_AT = 8 * 1024 * 1024;
const RECEIVE_RESUME_AT = 2 * 1024 * 1024;
const MAX_MEMORY_FALLBACK = 64 * 1024 * 1024;

function waitForBufferSpace(channel: RTCDataChannel): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      channel.removeEventListener("bufferedamountlow", finish);
      channel.removeEventListener("close", finish);
      resolve();
    };

    channel.addEventListener("bufferedamountlow", finish);
    channel.addEventListener("close", finish);

    if (channel.readyState !== "open" || channel.bufferedAmount <= BUFFER_HIGH) {
      finish();
      return;
    }

    fallbackTimer = setTimeout(finish, 250);
  });
}

export interface UseRoomSessionArgs {
  joinRequest?: { code: string; nonce: number } | null;
  initialFiles?: File[] | null;
  onJoinHandled?: () => void;
  onReset?: () => void;
  siteKey: string;
}

export function useRoomSession({
  joinRequest,
  initialFiles,
  onJoinHandled,
  onReset,
  siteKey,
}: UseRoomSessionArgs) {
  const [state, setState] = useState<RoomState>("idle");
  const [role, setRole] = useState<"sender" | "receiver" | null>(null);
  const [roomCode, setRoomCode] = useState("");
  const [roomLink, setRoomLink] = useState("");
  const [ttl, setTtl] = useState(15 * 60);
  const [files, setFiles] = useState<FileProgress[]>([]);
  const [overall, setOverall] = useState(0);
  const [speed, setSpeed] = useState("—");
  const [errorTitle, setErrorTitle] = useState("Connection failed");
  const [errorDetail, setErrorDetail] = useState("");
  const [copyFeedback, setCopyFeedback] = useState<"code" | "link" | null>(null);
  const [pendingNames, setPendingNames] = useState<string[]>([]);
  const [statusLine, setStatusLine] = useState("");
  const [peerCount, setPeerCount] = useState(0);
  const [channelReady, setChannelReady] = useState(false);
  const [sending, setSending] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [receivingToDisk, setReceivingToDisk] = useState(false);
  const [memoryFallback, setMemoryFallback] = useState(false);
  const [awaitingVerify, setAwaitingVerify] = useState(!!(initialFiles && initialFiles.length > 0));

  const selectedFilesRef = useRef<File[]>(initialFiles ?? []);
  const ttlRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reofferRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const signalingRef = useRef<SignalingClient | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const channelRef = useRef<RTCDataChannel | null>(null);
  const roleRef = useRef<"sender" | "receiver" | null>(null);
  const makingOffer = useRef(false);
  const offerSent = useRef(false);
  const pendingIce = useRef<RTCIceCandidateInit[]>([]);
  const remoteReady = useRef(false);
  const lastJoinNonce = useRef(0);
  const startedFromFiles = useRef(false);
  const restartAttempts = useRef(0);
  const transferCancelledRef = useRef(false);
  const activeTransferIdRef = useRef("");
  const pendingFileAckRef = useRef<{ index: number; resolve: () => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const pendingReceiverReadyRef = useRef<{
    transferId: string;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const receiveWriterRef = useRef<WritableFileStreamLike | null>(null);
  const receiveFileHandleRef = useRef<OpfsFileHandleLike | null>(null);
  const receiveOpfsRootRef = useRef<OpfsDirectoryHandleLike | null>(null);
  const receiveTempNameRef = useRef<string | null>(null);
  const receiveWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  const receiveQueuedBytesRef = useRef(0);
  const receivePausedRef = useRef(false);
  const receiveWriteFailedRef = useRef(false);
  const receiverPausedRef = useRef(false);
  const receiverResumeWaitersRef = useRef<Array<() => void>>([]);
  const receiveModeRef = useRef<"opfs" | "memory" | null>(null);

  useEffect(() => {
    if (initialFiles?.length && !startedFromFiles.current) {
      selectedFilesRef.current = initialFiles;
      setPendingNames(initialFiles.map((f) => f.name));
      setAwaitingVerify(true);
      setRole("sender");
      roleRef.current = "sender";
      startedFromFiles.current = true;
    }
  }, [initialFiles]);

  const clearTimers = useCallback(() => {
    if (ttlRef.current) clearInterval(ttlRef.current);
    ttlRef.current = null;
    if (reofferRef.current) clearTimeout(reofferRef.current);
    reofferRef.current = null;
  }, []);

  const teardownRtc = useCallback(() => {
    if (reofferRef.current) clearTimeout(reofferRef.current);
    reofferRef.current = null;
    try { channelRef.current?.close(); } catch { /* */ }
    try { pcRef.current?.close(); } catch { /* */ }
    channelRef.current = null;
    pcRef.current = null;
    pendingIce.current = [];
    remoteReady.current = false;
    offerSent.current = false;
    makingOffer.current = false;
    restartAttempts.current = 0;
    setChannelReady(false);
  }, []);

  const disconnectSignaling = useCallback(() => {
    signalingRef.current?.close();
    signalingRef.current = null;
  }, []);

  function resolvePendingFileAck() {
    const pending = pendingFileAckRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingFileAckRef.current = null;
    pending.resolve();
  }

  function resolvePendingReceiverReady(error?: Error) {
    const pending = pendingReceiverReadyRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingReceiverReadyRef.current = null;
    if (error) pending.reject(error);
    else pending.resolve();
  }

  function wakeSenderFromReceiverPause() {
    receiverPausedRef.current = false;
    const waiters = receiverResumeWaitersRef.current.splice(0);
    waiters.forEach((resolve) => resolve());
  }

  function waitForReceiverResume(): Promise<void> {
    return new Promise((resolve) => {
      receiverResumeWaitersRef.current.push(resolve);
    });
  }

  async function openReceiverFile(transferId: string, index: number, size: number) {
    const storage = navigator.storage as (StorageManager & {
      getDirectory?: () => Promise<OpfsDirectoryHandleLike>;
    }) | undefined;
    if (!storage || typeof storage.getDirectory !== "function") {
      throw new Error("Disk-backed receiving is not supported by this browser.");
    }

    const estimate = typeof storage.estimate === "function"
      ? await storage.estimate().catch(() => null)
      : null;
    if (estimate?.quota !== undefined && estimate?.usage !== undefined) {
      const available = Math.max(0, estimate.quota - estimate.usage);
      if (size > available) {
        throw new Error("There is not enough browser storage available for this file.");
      }
    }

    const root = await storage.getDirectory();
    const safeTransferId = transferId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
    if (transferCancelledRef.current) throw new Error("Transfer cancelled.");
    const internalName = `arixdrop-${safeTransferId}-${index}.part`;
    const handle = await root.getFileHandle(internalName, { create: true });
    if (transferCancelledRef.current) {
      try { await root.removeEntry?.(internalName); } catch { /* */ }
      throw new Error("Transfer cancelled.");
    }
    receiveFileHandleRef.current = handle;
    receiveOpfsRootRef.current = root;
    receiveTempNameRef.current = internalName;
    const writer = await handle.createWritable();
    if (transferCancelledRef.current) {
      try { await writer.abort?.(); } catch { /* */ }
      try { await root.removeEntry?.(internalName); } catch { /* */ }
      receiveFileHandleRef.current = null;
      receiveOpfsRootRef.current = null;
      receiveTempNameRef.current = null;
      throw new Error("Transfer cancelled.");
    }

    receiveWriterRef.current = writer;
    receiveWriteChainRef.current = Promise.resolve();
    receiveQueuedBytesRef.current = 0;
    receivePausedRef.current = false;
    receiveWriteFailedRef.current = false;
  }

  function cleanupReceiveStorage() {
    const writer = receiveWriterRef.current;
    const handle = receiveFileHandleRef.current;
    const root = receiveOpfsRootRef.current;
    const tempName = receiveTempNameRef.current;
    receiveWriterRef.current = null;
    receiveFileHandleRef.current = null;
    receiveOpfsRootRef.current = null;
    receiveTempNameRef.current = null;
    receiveQueuedBytesRef.current = 0;
    receivePausedRef.current = false;
    receiveModeRef.current = null;

    void (async () => {
      try { await receiveWriteChainRef.current; } catch { /* */ }
      try { await writer?.abort?.(); } catch { /* */ }
      try {
        if (root && tempName && root.removeEntry) await root.removeEntry(tempName);
        else await handle?.remove?.();
      } catch { /* */ }
    })();
  }

  function failReceive(ch: RTCDataChannel, transferId: string, error: unknown) {
    const message = error instanceof Error ? error.message : "Could not write the received file to storage.";
    transferCancelledRef.current = true;
    receiveWriteFailedRef.current = true;
    try {
      ch.send(JSON.stringify({ type: "receiver-error", transferId, message }));
    } catch { /* */ }
    cleanupReceiveStorage();
    setErrorTitle("Could not save received file");
    setErrorDetail(message);
    setStatusLine(message);
    setReceivingToDisk(false);
    setMemoryFallback(false);
    setState("error");
  }

  useEffect(
    () => () => {
      transferCancelledRef.current = true;
      const pending = pendingFileAckRef.current;
      if (pending) {
        clearTimeout(pending.timer);
        pendingFileAckRef.current = null;
        pending.resolve();
      }
      resolvePendingReceiverReady(new Error("Transfer session ended."));
      wakeSenderFromReceiverPause();
      cleanupReceiveStorage();
      clearTimers();
      disconnectSignaling();
      teardownRtc();
    },
    [clearTimers, disconnectSignaling, teardownRtc]
  );

  function startTTL(expiresAt: number, serverNow: number) {
    if (ttlRef.current) clearInterval(ttlRef.current);

    // Both peers count down to the same server-owned expiry timestamp.
    const serverClockOffset = serverNow - Date.now();
    const updateRemaining = () => {
      const remaining = Math.max(
        0,
        Math.ceil((expiresAt - (Date.now() + serverClockOffset)) / 1000)
      );
      setTtl(remaining);
      if (remaining <= 0) {
        clearTimers();
        disconnectSignaling();
        teardownRtc();
        setErrorTitle("Room expired");
        setErrorDetail("This room has expired. Create a new room to send files.");
        setState("error");
      }
    };

    updateRemaining();
    if (expiresAt > serverNow) {
      ttlRef.current = setInterval(updateRemaining, 1000);
    }
  }

  async function flushPendingIce(pc: RTCPeerConnection) {
    const queued = pendingIce.current.splice(0);
    for (const c of queued) {
      try {
        if (c.candidate === "") await pc.addIceCandidate(null);
        else await pc.addIceCandidate(c);
      } catch { /* */ }
    }
  }

  function scheduleReoffer() {
    if (reofferRef.current) clearTimeout(reofferRef.current);
    reofferRef.current = setTimeout(() => {
      if (channelRef.current?.readyState === "open") return;
      if (roleRef.current !== "sender") return;
      if (restartAttempts.current >= 3) {
        setStatusLine("Could not connect. Cancel and create a new room.");
        return;
      }
      restartAttempts.current += 1;
      setStatusLine(`Retrying connection (${restartAttempts.current}/3)…`);
      offerSent.current = false;
      makingOffer.current = false;
      void startOffer(true);
    }, 2500);
  }

  function setupPeerConnection() {
    if (pcRef.current) return pcRef.current;
    const pc = createPeerConnection(
      (candidate) => {
        try {
          signalingRef.current?.sendIce(
            candidate ? candidate.toJSON() : { candidate: "" }
          );
        } catch { /* */ }
      },
      (s) => {
        if (s === "connected") {
          setStatusLine("Connected — opening data channel…");
        } else if (s === "failed") {
          setChannelReady(false);
          setStatusLine("Connection failed — retrying…");
          if (roleRef.current === "sender") {
            offerSent.current = false;
            makingOffer.current = false;
            void startOffer(true);
          }
        } else if (s === "disconnected") {
          setStatusLine("Connection interrupted — waiting…");
        }
      }
    );
    pcRef.current = pc;
    pc.ondatachannel = (ev) => {
      const ch = ev.channel;
      ch.binaryType = "arraybuffer";
      channelRef.current = ch;
      wireChannel(ch, "receiver");
    };
    return pc;
  }

  function wireChannel(ch: RTCDataChannel, who: "sender" | "receiver") {
    ch.onopen = () => {
      if (reofferRef.current) clearTimeout(reofferRef.current);
      reofferRef.current = null;
      restartAttempts.current = 0;
      setChannelReady(true);
      setStatusLine(
        who === "sender"
          ? "Connected — press Send files when ready"
          : "Connected — waiting for files…"
      );
    };
    ch.onclose = () => {
      setChannelReady(false);
      wakeSenderFromReceiverPause();
      resolvePendingReceiverReady(new Error("The peer disconnected before receiving could start."));
      resolvePendingFileAck();
      if (who === "receiver" && receiveTransferId && !transferCancelledRef.current) {
        transferCancelledRef.current = true;
        cleanupReceiveStorage();
        setReceivingToDisk(false);
        setMemoryFallback(false);
        setErrorTitle("Connection interrupted");
        setErrorDetail("The sender disconnected before all files were received. The partial temporary file was removed.");
        setState("error");
      }
    };
    ch.onerror = () => {
      setStatusLine("Data channel error");
    };

    let receiveMeta: { name: string; size: number }[] = [];
    let current = 0;
    let received = 0;
    let chunks: BlobPart[] = [];
    let lastUi = 0;
    let recvT0 = 0;
    let receiveTransferId = "";

    const sendReceiverError = (message: string) => {
      try {
        ch.send(JSON.stringify({ type: "receiver-error", transferId: receiveTransferId, message }));
      } catch { /* */ }
    };

    const finishReceivedFile = async () => {
      const meta = receiveMeta[current];
      if (!meta) return;

      try {
        if (receiveModeRef.current === "opfs") {
          if (transferCancelledRef.current) return;
          await receiveWriteChainRef.current;
          if (transferCancelledRef.current) return;
          const writer = receiveWriterRef.current;
          const handle = receiveFileHandleRef.current;
          if (!writer || !handle) throw new Error("The temporary file could not be finalized.");
          await writer.close();
          receiveWriterRef.current = null;
          if (transferCancelledRef.current) return;

          const savedFile = await handle.getFile();
          if (transferCancelledRef.current) return;
          const cleanupRoot = receiveOpfsRootRef.current;
          const cleanupName = receiveTempNameRef.current;
          const url = URL.createObjectURL(savedFile);
          const a = document.createElement("a");
          a.href = url;
          a.download = meta.name;
          a.rel = "noopener";
          document.body.appendChild(a);
          a.click();
          a.remove();

          // Keep the backing file available while the browser streams its
          // download. Use a conservative size-based retention period because
          // browsers do not expose a reliable completion event for anchor downloads.
          const retentionMs = Math.min(
            24 * 60 * 60 * 1000,
            Math.max(15 * 60 * 1000, (meta.size / (1024 * 1024)) * 1000 + 15 * 60 * 1000)
          );
          setTimeout(() => {
            URL.revokeObjectURL(url);
            if (cleanupRoot && cleanupName && cleanupRoot.removeEntry) {
              void cleanupRoot.removeEntry(cleanupName).catch(() => { /* best effort */ });
            } else if (handle.remove) {
              void handle.remove().catch(() => { /* best effort */ });
            }
          }, retentionMs);
          receiveFileHandleRef.current = null;
          receiveOpfsRootRef.current = null;
          receiveTempNameRef.current = null;
        } else {
          const blob = new Blob(chunks, { type: "application/octet-stream" });
          chunks = [];
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = meta.name;
          a.rel = "noopener";
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        }

        received = 0;
        setFiles((prev) =>
          prev.map((f, i) => (i === current ? { ...f, progress: 1, status: "done" } : f))
        );

        const completedIndex = current;
        current += 1;

        if (current < receiveMeta.length && receiveModeRef.current === "opfs") {
          await openReceiverFile(receiveTransferId, current, receiveMeta[current].size);
        }

        ch.send(JSON.stringify({ type: "file-ack", index: completedIndex, transferId: receiveTransferId }));

        if (current >= receiveMeta.length) {
          setOverall(1);
          setState("complete");
          setStatusLine("Files saved. Your browser downloads are ready.");
          setReceivingToDisk(false);
          setMemoryFallback(false);
          receiveModeRef.current = null;
          receiveTransferId = "";
          activeTransferIdRef.current = "";
        }
      } catch (error) {
        failReceive(ch, receiveTransferId, error);
      }
    };

    ch.onmessage = (ev) => {
      if (typeof ev.data !== "string") {
        if (who !== "receiver" || transferCancelledRef.current || receiveWriteFailedRef.current) return;
        const raw = ev.data as ArrayBuffer;
        const meta = receiveMeta[current];
        if (!meta) return;

        if (receiveModeRef.current === "opfs") {
          receiveQueuedBytesRef.current += raw.byteLength;
          if (receiveQueuedBytesRef.current >= RECEIVE_PAUSE_AT && !receivePausedRef.current) {
            receivePausedRef.current = true;
            try {
              ch.send(JSON.stringify({ type: "receiver-pause", transferId: receiveTransferId }));
            } catch { /* The connection error path handles a closed channel. */ }
          }

          receiveWriteChainRef.current = receiveWriteChainRef.current.then(async () => {
            const writer = receiveWriterRef.current;
            if (!writer) throw new Error("The disk writer is no longer available.");
            await writer.write(raw);
            receiveQueuedBytesRef.current = Math.max(0, receiveQueuedBytesRef.current - raw.byteLength);
            if (receivePausedRef.current && receiveQueuedBytesRef.current <= RECEIVE_RESUME_AT) {
              receivePausedRef.current = false;
              try {
                ch.send(JSON.stringify({ type: "receiver-resume", transferId: receiveTransferId }));
              } catch { /* The connection error path handles a closed channel. */ }
            }
          }).catch((error) => {
            if (!receiveWriteFailedRef.current && !transferCancelledRef.current) {
              receiveWriteFailedRef.current = true;
              sendReceiverError(error instanceof Error ? error.message : "Disk write failed.");
              const failedWriter = receiveWriterRef.current;
              const failedHandle = receiveFileHandleRef.current;
              const failedRoot = receiveOpfsRootRef.current;
              const failedName = receiveTempNameRef.current;
              receiveWriterRef.current = null;
              receiveFileHandleRef.current = null;
              receiveOpfsRootRef.current = null;
              receiveTempNameRef.current = null;
              if (failedWriter?.abort) void failedWriter.abort().catch(() => { /* best effort */ });
              if (failedRoot && failedName && failedRoot.removeEntry) {
                void failedRoot.removeEntry(failedName).catch(() => { /* best effort */ });
              } else if (failedHandle?.remove) {
                void failedHandle.remove().catch(() => { /* best effort */ });
              }
              setErrorTitle("Could not save received file");
              setErrorDetail(error instanceof Error ? error.message : "Disk write failed.");
              setStatusLine("The file could not be written to device storage.");
              setReceivingToDisk(false);
              setState("error");
              transferCancelledRef.current = true;
            }
          });
        } else {
          // Compatibility fallback only for browsers without OPFS.
          // This path retains the original in-memory behavior.
          chunks.push(raw);
        }

        received += raw.byteLength;
        const total = meta.size || 1;
        const p = Math.min(1, received / total);
        const doneSizes = receiveMeta.slice(0, current).reduce((a, f) => a + f.size, 0);
        const all = receiveMeta.reduce((a, f) => a + f.size, 0) || 1;
        const overallP = Math.min(1, (doneSizes + received) / all);
        const now = performance.now();
        if (now - lastUi > 150 || p >= 1) {
          lastUi = now;
          setFiles((prev) =>
            prev.map((f, i) => (i === current ? { ...f, progress: p, status: "transferring" } : f))
          );
          setOverall(overallP);
          if (recvT0) {
            const elapsed = (now - recvT0) / 1000;
            if (elapsed > 0.25) {
              setSpeed(((doneSizes + received) / (1024 * 1024) / elapsed).toFixed(1) + " MB/s");
            }
          }
        }
        return;
      }

      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (msg.type === "cancel") {
        if (msg.transferId && activeTransferIdRef.current && msg.transferId !== activeTransferIdRef.current) return;
        transferCancelledRef.current = true;
        resolvePendingFileAck();
        resolvePendingReceiverReady();
        wakeSenderFromReceiverPause();
        cleanupReceiveStorage();
        receiveMeta = [];
        current = 0;
        received = 0;
        chunks = [];
        receiveTransferId = "";
        receiveModeRef.current = null;
        activeTransferIdRef.current = "";
        setSending(false);
        setReceivingToDisk(false);
        setMemoryFallback(false);
        setFiles([]);
        setOverall(0);
        setSpeed("—");
        setStatusLine("Transfer cancelled by the other device. You can start another transfer.");
        setState("waiting");
        return;
      }

      if (who === "sender") {
        if (msg.type === "receiver-ready" && msg.transferId === activeTransferIdRef.current) {
          resolvePendingReceiverReady();
        } else if (msg.type === "receiver-pause" && msg.transferId === activeTransferIdRef.current) {
          receiverPausedRef.current = true;
        } else if (msg.type === "receiver-resume" && msg.transferId === activeTransferIdRef.current) {
          wakeSenderFromReceiverPause();
        } else if (msg.type === "receiver-error" && msg.transferId === activeTransferIdRef.current) {
          transferCancelledRef.current = true;
          const error = new Error(typeof msg.message === "string" ? msg.message : "The receiving device could not save the file.");
          resolvePendingReceiverReady(error);
          resolvePendingFileAck();
          wakeSenderFromReceiverPause();
          setErrorTitle("Receiver could not save file");
          setErrorDetail(error.message);
          setState("error");
        } else if (msg.type === "file-ack" && msg.transferId === activeTransferIdRef.current && pendingFileAckRef.current?.index === msg.index) {
          resolvePendingFileAck();
        }
        return;
      }

      if (msg.type === "manifest") {
        transferCancelledRef.current = false;
        receiveTransferId = typeof msg.transferId === "string" ? msg.transferId : "";
        activeTransferIdRef.current = receiveTransferId;
        receiveMeta = Array.isArray(msg.files) ? msg.files : [];
        current = 0;
        received = 0;
        chunks = [];
        receiveModeRef.current = null;
        receiveWriteFailedRef.current = false;
        lastUi = 0;
        recvT0 = 0;
        setState("transfer");
        setReceivingToDisk(false);
        setMemoryFallback(false);
        setStatusLine("Preparing disk-backed storage…");
        setFiles(
          receiveMeta.map((f: { name: string; size: number }) => ({
            name: f.name,
            size: f.size,
            progress: 0,
            status: "queued" as const,
          }))
        );
        setOverall(0);
        setSpeed("—");

        if (receiveMeta.length === 0) {
          failReceive(ch, receiveTransferId, new Error("The sender did not provide any files."));
          return;
        }

        void (async () => {
          try {
            await openReceiverFile(receiveTransferId, 0, receiveMeta[0].size);
            receiveModeRef.current = "opfs";
            setReceivingToDisk(true);
            recvT0 = performance.now();
            setStatusLine("Receiving directly into disk-backed browser storage…");
            ch.send(JSON.stringify({ type: "receiver-ready", transferId: receiveTransferId, mode: "opfs" }));
          } catch (error) {
            if (transferCancelledRef.current) return;
            const storage = navigator.storage as (StorageManager & { getDirectory?: () => Promise<OpfsDirectoryHandleLike> }) | undefined;
            if (!storage || typeof storage.getDirectory !== "function") {
              const oversized = receiveMeta.find((file) => file.size > MAX_MEMORY_FALLBACK);
              if (oversized) {
                failReceive(ch, receiveTransferId, new Error(`This browser cannot stream "${oversized.name}" to disk. Use an up-to-date browser with disk-backed file storage.`));
                return;
              }
              receiveModeRef.current = "memory";
              setMemoryFallback(true);
              recvT0 = performance.now();
              setStatusLine("Disk streaming is unavailable in this browser. Using memory fallback.");
              try {
                ch.send(JSON.stringify({ type: "receiver-ready", transferId: receiveTransferId, mode: "memory" }));
              } catch { /* */ }
            } else {
              failReceive(ch, receiveTransferId, error);
            }
          }
        })();
      } else if (msg.type === "file-done" && (!msg.transferId || msg.transferId === receiveTransferId)) {
        void finishReceivedFile();
      }
    };
  }

  async function startOffer(iceRestart = false) {
    if (roleRef.current !== "sender") return;
    if (makingOffer.current) return;
    if (offerSent.current && !iceRestart) return;
    if (channelRef.current?.readyState === "open") return;

    makingOffer.current = true;
    try {
      const pc = setupPeerConnection();
      if (!channelRef.current || channelRef.current.readyState === "closed") {
        const ch = createDataChannel(pc);
        channelRef.current = ch;
        wireChannel(ch, "sender");
      }
      const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      await pc.setLocalDescription(offer);
      signalingRef.current?.sendOffer(offer);
      offerSent.current = true;
      setStatusLine("Negotiating connection…");
      scheduleReoffer();
    } catch (e) {
      setStatusLine(e instanceof Error ? e.message : "Could not start connection");
      offerSent.current = false;
    } finally {
      makingOffer.current = false;
    }
  }

  async function handleSignalMessage(ev: {
    type: string;
    payload?: unknown;
    peers?: number;
    expiresAt?: number;
    serverNow?: number;
  }) {
    if (ev.type === "joined" && typeof ev.peers === "number") {
      if (typeof ev.expiresAt === "number" && typeof ev.serverNow === "number") {
        startTTL(ev.expiresAt, ev.serverNow);
      }
      setPeerCount(ev.peers);
      if (ev.peers >= 2) {
        setStatusLine(
          roleRef.current === "sender"
            ? "Both devices in room — connecting…"
            : "Both devices in room — waiting for connection…"
        );
        if (roleRef.current === "sender") void startOffer(false);
      } else {
        setStatusLine(
          roleRef.current === "sender"
            ? "Waiting for the other device to join…"
            : "Joined — waiting for the sender…"
        );
      }
    }
    if (ev.type === "peer-joined") {
      setPeerCount(2);
      setStatusLine(
        roleRef.current === "sender"
          ? "Other device joined — connecting…"
          : "Sender is here — waiting for connection…"
      );
      if (roleRef.current === "sender") void startOffer(false);
    }
    if (ev.type === "peer-left") {
      setPeerCount((n) => Math.max(0, n - 1));
      setChannelReady(false);
      offerSent.current = false;
      setStatusLine("Other device left");
    }
    if (ev.type === "offer" && roleRef.current === "receiver" && ev.payload) {
      try {
        const pc = setupPeerConnection();
        const desc = ev.payload as RTCSessionDescriptionInit;
        if (pc.signalingState === "have-local-offer") return;
        await pc.setRemoteDescription(desc);
        remoteReady.current = true;
        await flushPendingIce(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        signalingRef.current?.sendAnswer(answer);
        setStatusLine("Finishing connection…");
      } catch (e) {
        setStatusLine(e instanceof Error ? e.message : "Failed to accept connection");
      }
    }
    if (ev.type === "answer" && roleRef.current === "sender" && ev.payload) {
      try {
        const pc = pcRef.current;
        if (!pc) return;
        if (pc.signalingState === "have-local-offer") {
          await pc.setRemoteDescription(ev.payload as RTCSessionDescriptionInit);
          remoteReady.current = true;
          await flushPendingIce(pc);
          setStatusLine("Finishing connection…");
        }
      } catch {
        /* ignore duplicate */
      }
    }
    if (ev.type === "ice" && ev.payload) {
      const init = ev.payload as RTCIceCandidateInit;
      const pc = pcRef.current;
      if (!pc || !remoteReady.current) {
        pendingIce.current.push(init);
      } else {
        try {
          if (init.candidate === "") await pc.addIceCandidate(null);
          else await pc.addIceCandidate(init);
        } catch { /* */ }
      }
    }
    if (ev.type === "error") {
      setErrorTitle("Room error");
      setErrorDetail(String(ev.payload || "Unknown"));
      setState("error");
    }
  }

  async function connectAndJoin(code: string, as: "sender" | "receiver", token: string) {
    roleRef.current = as;
    disconnectSignaling();
    teardownRtc();
    const client = new SignalingClient();
    signalingRef.current = client;
    client.on((ev) => {
      void handleSignalMessage(ev as {
        type: string;
        payload?: unknown;
        peers?: number;
        expiresAt?: number;
        serverNow?: number;
      });
      if (ev.type === "socket-error") {
        setErrorTitle("Signaling unavailable");
        setErrorDetail(ev.message);
        setState("error");
      }
    });
    await client.connect(code, as, token);
  }

  useEffect(() => {
    if (!joinRequest) return;
    const code = joinRequest.code.toUpperCase();
    if (!ROOM_CODE_PATTERN.test(code)) {
      setErrorTitle("Invalid room code");
      setErrorDetail("Check the invitation and enter the full 12-character code.");
      setState("error");
      onJoinHandled?.();
      return;
    }
    if (joinRequest.nonce === lastJoinNonce.current) return;
    lastJoinNonce.current = joinRequest.nonce;
    let cancelled = false;
    (async () => {
      clearTimers();
      disconnectSignaling();
      teardownRtc();
      setRole("receiver");
      roleRef.current = "receiver";
      setAwaitingVerify(false);
      setState("connecting");
      setStatusLine("Connecting to room…");
      setRoomCode(code);
      setRoomLink("");
      setPendingNames([]);
      setPeerCount(0);
      try {
        await connectAndJoin(code, "receiver", code);
        if (!cancelled) {
          setState("waiting");
          onJoinHandled?.();
          try { setupPeerConnection(); } catch { /* */ }
        }
      } catch (e) {
        if (!cancelled) {
          setErrorTitle("Could not join");
          setErrorDetail(e instanceof Error ? e.message : "Connection failed");
          setState("error");
          onJoinHandled?.();
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joinRequest?.nonce, joinRequest?.code]);

  async function confirmAndCreateRoom() {
    if (!siteKey || !turnstileToken) {
      setStatusLine("Complete the security check to continue.");
      return;
    }
    const selected = selectedFilesRef.current;
    if (!selected.length) return;
    setAwaitingVerify(false);
    setPendingNames(selected.map((file) => file.name));
    selectedFilesRef.current = selected;
    setRole("sender");
    roleRef.current = "sender";
    setState("creating");
    clearTimers();
    disconnectSignaling();
    teardownRtc();
    try {
      const created = await createRoom(turnstileToken);
      const code = created.code;
      const link = window.location.origin + "/#room=" + encodeURIComponent(code);
      setRoomCode(code);
      setRoomLink(link);
      await connectAndJoin(code, "sender", created.senderToken);
      setState("waiting");
      setStatusLine("Waiting for the other device to join…");
      try {
        const pc = setupPeerConnection();
        if (!channelRef.current) {
          const ch = createDataChannel(pc);
          channelRef.current = ch;
          wireChannel(ch, "sender");
        }
      } catch { /* */ }
    } catch (e) {
      setErrorTitle("Could not create room");
      setErrorDetail(e instanceof Error ? e.message : "The room could not be created. Please try again.");
      setState("error");
    }
  }

  async function sendFilesNow() {
    const ch = channelRef.current;
    const selected = selectedFilesRef.current;
    if (!ch || ch.readyState !== "open" || !selected.length) {
      setStatusLine("Wait until both devices are connected, then try again.");
      return;
    }

    transferCancelledRef.current = false;
    const transferId = typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : Date.now().toString(36) + Math.random().toString(36).slice(2);
    activeTransferIdRef.current = transferId;
    setSending(true);
    setState("transfer");
    setFiles(selected.map((f) => ({ name: f.name, size: f.size, progress: 0, status: "queued" as const })));
    const totalSize = selected.reduce((a, f) => a + f.size, 0) || 1;
    let sentTotal = 0;
    let t0 = 0;
    let lastUi = 0;

    try {
      const receiverReady = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pendingReceiverReadyRef.current?.transferId === transferId) {
            pendingReceiverReadyRef.current = null;
          }
          reject(new Error("The receiving device did not prepare storage in time."));
        }, 120_000);
        pendingReceiverReadyRef.current = { transferId, resolve, reject, timer };
      });
      try {
        ch.send(JSON.stringify({ type: "manifest", transferId, files: selected.map((f) => ({ name: f.name, size: f.size })) }));
      } catch (error) {
        const pending = pendingReceiverReadyRef.current;
        if (pending?.transferId === transferId) {
          clearTimeout(pending.timer);
          pendingReceiverReadyRef.current = null;
        }
        throw error;
      }
      await receiverReady;
      if (transferCancelledRef.current) return;
      t0 = performance.now();

      for (let fi = 0; fi < selected.length; fi++) {
        if (transferCancelledRef.current) return;
        const file = selected[fi];
        let offset = 0;
        setFiles((prev) => prev.map((f, i) => (i === fi ? { ...f, status: "transferring" } : f)));

        while (offset < file.size) {
          while (true) {
            if (transferCancelledRef.current) return;
            if (ch.readyState !== "open") throw new Error("The peer connection closed during transfer.");
            if (receiverPausedRef.current) {
              await waitForReceiverResume();
              continue;
            }
            if (ch.bufferedAmount > BUFFER_HIGH) {
              await waitForBufferSpace(ch);
              continue;
            }
            break;
          }

          if (transferCancelledRef.current) return;

          const slice = file.slice(offset, offset + CHUNK_SIZE);
          const buf = await slice.arrayBuffer();
          if (transferCancelledRef.current) return;
          ch.send(buf);
          offset += buf.byteLength;
          sentTotal += buf.byteLength;

          const now = performance.now();
          if (now - lastUi > 150 || offset >= file.size) {
            lastUi = now;
            setFiles((prev) => prev.map((f, i) => (i === fi ? { ...f, progress: offset / Math.max(1, file.size) } : f)));
            setOverall(sentTotal / totalSize);
            const elapsed = (now - t0) / 1000;
            if (elapsed > 0.25) {
              setSpeed((sentTotal / (1024 * 1024) / elapsed).toFixed(1) + " MB/s");
            }
          }
        }

        if (transferCancelledRef.current) return;
        const acknowledgement = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (pendingFileAckRef.current?.index === fi) pendingFileAckRef.current = null;
            reject(new Error("The receiving device did not confirm the file. Check the connection and try again."));
          }, 5 * 60_000);
          pendingFileAckRef.current = {
            index: fi,
            timer,
            resolve: () => {
              clearTimeout(timer);
              resolve();
            },
          };
        });
        try {
          ch.send(JSON.stringify({ type: "file-done", index: fi, transferId }));
        } catch (error) {
          resolvePendingFileAck();
          throw error;
        }
        await acknowledgement;
        if (transferCancelledRef.current) return;
        setFiles((prev) => prev.map((f, i) => (i === fi ? { ...f, progress: 1, status: "done" } : f)));
      }

      if (transferCancelledRef.current) return;
      setOverall(1);
      setState("complete");
    } catch (e) {
      if (!transferCancelledRef.current) {
        setErrorTitle("Transfer interrupted");
        setErrorDetail(e instanceof Error ? e.message : "The connection stopped before the transfer finished.");
        setState("error");
      }
    } finally {
      setSending(false);
    }
  }

  function cancelTransfer() {
    if (state !== "transfer") return;
    transferCancelledRef.current = true;
    cleanupReceiveStorage();
    setReceivingToDisk(false);
    setMemoryFallback(false);
    const ch = channelRef.current;
    if (ch?.readyState === "open") {
      try {
        ch.send(JSON.stringify({ type: "cancel", transferId: activeTransferIdRef.current }));
      } catch {
        /* Local cancellation still takes effect if the peer has disconnected. */
      }
    }
    resolvePendingFileAck();
    resolvePendingReceiverReady(new Error("Transfer cancelled."));
    wakeSenderFromReceiverPause();
    activeTransferIdRef.current = "";
    setSending(false);
    setFiles([]);
    setOverall(0);
    setSpeed("—");
    setStatusLine("Transfer cancelled. You can try again while both devices stay connected.");
    setState("waiting");
  }

  async function copy(text: string, kind: "code" | "link") {
    try {
      await navigator.clipboard.writeText(text);
      setCopyFeedback(kind);
      setTimeout(() => setCopyFeedback(null), 1500);
    } catch { /* */ }
  }

  function reset() {
    transferCancelledRef.current = true;
    cleanupReceiveStorage();
    setReceivingToDisk(false);
    setMemoryFallback(false);
    resolvePendingFileAck();
    resolvePendingReceiverReady(new Error("Session reset."));
    wakeSenderFromReceiverPause();
    activeTransferIdRef.current = "";
    clearTimers();
    disconnectSignaling();
    teardownRtc();
    setState("idle");
    setRole(null);
    roleRef.current = null;
    setFiles([]);
    setPendingNames([]);
    setOverall(0);
    setSpeed("—");
    setStatusLine("");
    setPeerCount(0);
    setSending(false);
    setAwaitingVerify(false);
    setRoomCode("");
    setRoomLink("");
    selectedFilesRef.current = [];
    setTurnstileToken(null);
    startedFromFiles.current = false;
    onReset?.();
  }

  function formatTTL(s: number) {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m}:${sec.toString().padStart(2, "0")}`;
  }

  const canSend =
    role === "sender" && peerCount >= 2 && channelReady && !sending && state === "waiting";
  const canCreate = Boolean(siteKey && turnstileToken);

  return {
    state, role, roomCode, roomLink, ttl, files, overall, speed,
    errorTitle, errorDetail, copyFeedback, pendingNames, statusLine,
    peerCount, channelReady, sending, turnstileToken, setTurnstileToken,
    receivingToDisk, memoryFallback, awaitingVerify, canSend, canCreate,
    confirmAndCreateRoom, sendFilesNow, cancelTransfer, copy, reset, formatTTL,
  };
}
