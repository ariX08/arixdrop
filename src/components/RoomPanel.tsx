"use client";

import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { motion, AnimatePresence } from "motion/react";
import CometDial from "@/components/CometDial";
import SpecularButton from "@/components/SpecularButton";
import { TurnstileWidget } from "@/components/TurnstileWidget";
import { formatBytes } from "@/lib/webrtc";
import { useRoomSession } from "@/lib/useRoomSession";

interface RoomPanelProps {
  joinRequest?: { code: string; nonce: number } | null;
  initialFiles?: File[] | null;
  onJoinHandled?: () => void;
  onReset?: () => void;
}

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || "";

export function RoomPanel({ joinRequest, initialFiles, onJoinHandled, onReset }: RoomPanelProps) {
  const s = useRoomSession({
    joinRequest,
    initialFiles,
    onJoinHandled,
    onReset,
    siteKey: SITE_KEY,
  });

  const [desktopDevice, setDesktopDevice] = useState(false);
  const [mobileDevice, setMobileDevice] = useState(false);
  const [showQr, setShowQr] = useState(true);

  useEffect(() => {
    const media = window.matchMedia("(min-width: 768px) and (pointer: fine)");
    const update = () => {
      const desktop = media.matches && !/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
      setDesktopDevice(desktop);
      setShowQr(desktop);
    };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const userAgentMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
    const touchTablet = navigator.maxTouchPoints > 1 &&
      window.matchMedia("(pointer: coarse)").matches &&
      window.innerWidth < 1100;
    setMobileDevice(userAgentMobile || touchTablet);
  }, []);

  useEffect(() => {
    if (s.state !== "transfer" || !mobileDevice) return;
    const warnBeforeClose = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeClose);
    return () => window.removeEventListener("beforeunload", warnBeforeClose);
  }, [s.state, mobileDevice]);

  const activeFile = s.files.find((f) => f.status === "transferring") || s.files[s.files.length - 1];
  const totalBytes = s.files.reduce((a, f) => a + f.size, 0);
  const transferred = Math.round(s.overall * totalBytes);

  return (
    <div className="glass room-panel rounded-2xl overflow-hidden" role="region" aria-label="Transfer room">
      <AnimatePresence mode="wait">
        {s.awaitingVerify && (
          <motion.div key="verify" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="p-6 sm:p-8">
            <div className="flex items-center justify-between mb-5">
              <span className="text-sm font-medium text-[var(--ink)]">Ready to create room</span>
              <button type="button" onClick={s.reset} className="text-xs text-[var(--muted)] transition-colors hover:text-red-600 dark:hover:text-red-400">Cancel</button>
            </div>
            {s.pendingNames.length > 0 && (
              <div className="mb-4 rounded-xl border border-[var(--border)] bg-[var(--accent-soft)] p-3">
                <p className="text-xs font-medium text-[var(--muted)] mb-2">Files</p>
                <ul className="space-y-1 max-h-28 overflow-y-auto">
                  {s.pendingNames.map((name) => (
                    <li key={name} className="text-sm text-[var(--ink)] truncate">{name}</li>
                  ))}
                </ul>
              </div>
            )}
            <p className="text-sm text-[var(--muted)] mb-3 text-center">Quick security check before creating your room</p>
            <TurnstileWidget
              size="normal"
              action="create_room"
              onSuccess={(token) => s.setTurnstileToken(token)}
              onError={() => s.setTurnstileToken(null)}
              onExpire={() => s.setTurnstileToken(null)}
            />
            <div className="mt-4">
              <SpecularButton size="md" radius={12} tint="#635bff" tintOpacity={0.98} textColor="#ffffff" lineColor="#c4b5fd" baseColor="#4c1d95" intensity={1.1} idleIntensity={0.4} disabled={!s.canCreate} className="w-full" onClick={s.confirmAndCreateRoom}>
                {s.canCreate ? "Create room" : "Complete verification…"}
              </SpecularButton>
            </div>
          </motion.div>
        )}

        {!s.awaitingVerify && (s.state === "creating" || s.state === "connecting") && (
          <motion.div key="loading" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="p-6 sm:p-8">
            <div className="flex items-center justify-between mb-6">
              <span className="text-sm font-medium text-[var(--muted)]">
                {s.state === "connecting" ? "Joining room…" : "Creating room…"}
              </span>
              <span className="inline-block w-4 h-4 border-2 border-[var(--accent)] border-t-transparent rounded-full animate-spin" />
            </div>
            <p className="text-sm text-[var(--muted)] text-center py-10">{s.statusLine || "Working…"}</p>
          </motion.div>
        )}

        {!s.awaitingVerify && s.state === "waiting" && (
          <motion.div key="waiting" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="p-6 sm:p-8">
            <div className="flex items-center justify-between mb-5">
              <span className="text-sm font-medium text-[var(--ink)]">{s.role === "receiver" ? "Joined room" : "Room ready"}</span>
              <span className="text-xs text-[var(--muted)] tabular-nums">Expires in {s.formatTTL(s.ttl)}</span>
            </div>

            <div className={desktopDevice && s.role === "sender" && s.roomLink ? "grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_224px] gap-6 items-start" : ""}>
              <div className="min-w-0">
                <div className="mb-6">
                  <label className="block text-xs font-medium text-[var(--muted)] mb-2">Room code</label>
                  <div className="flex items-center gap-3 flex-wrap">
                    <p className="room-code font-[family-name:var(--font-instrument)] font-semibold text-2xl sm:text-3xl text-[var(--ink)] select-all tracking-widest">{s.roomCode}</p>
                    {s.role === "sender" && (
                      <button type="button" onClick={() => s.copy(s.roomCode, "code")} className="h-9 px-3 rounded-lg border border-[var(--border-strong)] text-sm text-[var(--ink)]">
                        {s.copyFeedback === "code" ? "Copied" : "Copy"}
                      </button>
                    )}
                  </div>
                  {s.role === "sender" && s.roomLink && (
                    <div className="mt-3 flex gap-2">
                      <input type="text" readOnly value={s.roomLink} className="min-w-0 flex-1 h-10 px-3 rounded-lg border border-[var(--border)] bg-[var(--bg-soft)] text-sm text-[var(--ink)]" />
                      <button type="button" onClick={() => s.copy(s.roomLink, "link")} className="h-10 px-3 rounded-lg border border-[var(--border-strong)] text-sm text-[var(--ink)] shrink-0">
                        {s.copyFeedback === "link" ? "Copied" : "Copy link"}
                      </button>
                    </div>
                  )}
                </div>

                <p className="text-sm text-[var(--muted)] mb-1">
                  Devices in room: <span className="text-[var(--ink)] font-medium tabular-nums">{s.peerCount}/2</span>
                </p>
                <p className="text-sm text-[var(--muted)] mb-5">{s.statusLine}</p>
                {s.role === "sender" && (
                  <SpecularButton size="md" radius={12} tint="#635bff" tintOpacity={0.98} textColor="#ffffff" lineColor="#c4b5fd" baseColor="#4c1d95" intensity={1.1} idleIntensity={0.4} disabled={!s.canSend} className="w-full" onClick={s.sendFilesNow}>
                    {s.canSend ? "Send files" : "Waiting for connection…"}
                  </SpecularButton>
                )}
                <button type="button" onClick={s.reset} className="w-full mt-3 h-10 rounded-xl text-sm text-[var(--muted)] transition-colors hover:text-red-600 dark:hover:text-red-400">Cancel</button>
              </div>

              {desktopDevice && s.role === "sender" && s.roomLink && (
                <aside className="rounded-2xl border border-[var(--border)] bg-[var(--bg-soft)] p-4">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-[var(--ink)]">Scan to join</p>
                      <p className="text-[11px] text-[var(--muted)] mt-0.5">Open your phone camera</p>
                    </div>
                    <button type="button" onClick={() => setShowQr((visible) => !visible)} className="text-xs font-medium text-[var(--accent)] hover:opacity-80 shrink-0">
                      {showQr ? "Hide" : "Show"}
                    </button>
                  </div>
                  {showQr ? (
                    <div className="mt-3 flex justify-center">
                      <div className="rounded-xl bg-white p-3 shadow-sm">
                        <QRCodeSVG value={s.roomLink} size={168} level="M" includeMargin={true} bgColor="#ffffff" fgColor="#151515" title="Scan to join this ArixDrop room" />
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3 h-[194px] rounded-xl border border-dashed border-[var(--border-strong)] flex items-center justify-center text-xs text-[var(--muted)]">
                      QR code hidden
                    </div>
                  )}
                </aside>
              )}
            </div>
          </motion.div>
        )}

        {!s.awaitingVerify && s.state === "transfer" && (
          <motion.div key="transfer" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.28, ease: "easeOut" }} className="p-7 sm:p-9">
            <div className="flex items-center justify-between gap-3 mb-3">
              <span className="text-sm font-medium text-[var(--ink)]">
                {s.role === "receiver" ? "Receiving" : "Sending"}
              </span>
              <span className="text-xs text-[var(--muted)] tabular-nums shrink-0">{s.speed}</span>
            </div>

            {activeFile && (
              <p className="text-sm text-[var(--ink)] truncate mb-1 text-center" title={activeFile.name}>
                {activeFile.name}
              </p>
            )}

            <div className="flex justify-center py-3">
              <CometDial
                value={Math.min(100, Math.max(0, Math.round(s.overall * 100)))}
                size={216}
                label={s.role === "receiver" ? "Receiving progress" : "Sending progress"}
              />
            </div>

            <div className="mt-1 flex items-center justify-between gap-2 text-xs text-[var(--muted)] tabular-nums">
              <span>{formatBytes(transferred)} transferred</span>
              <span>{formatBytes(totalBytes || 0)} total</span>
            </div>
            {s.role === "receiver" && s.memoryFallback && (
              <p role="status" className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-[var(--ink)]">
                This browser can’t save a file this large. Open the room on a newer browser to receive it.
              </p>
            )}

            {s.files.length > 1 && (
              <p className="mt-3 text-center text-xs text-[var(--muted)]">
                {s.files.filter((f) => f.status === "done").length} of {s.files.length} files confirmed
              </p>
            )}

            {mobileDevice && (
              <div role="status" className="mt-5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-3 text-sm text-[var(--ink)]">
                <div className="flex items-start gap-2">
                  <svg className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-300" width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M12 8v5m0 3h.01M10.3 3.9 2.7 17.1A1.9 1.9 0 0 0 4.3 20h15.4a1.9 1.9 0 0 0 1.6-2.9L13.7 3.9a2 2 0 0 0-3.4 0Z" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  <p><strong>Keep this page open.</strong> Do not close this tab or your browser until the transfer finishes.</p>
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={s.cancelTransfer}
              className="mt-5 w-full h-10 rounded-xl border border-[var(--border-strong)] text-sm font-medium text-[var(--muted)] transition-colors hover:border-red-500/50 hover:bg-red-500/10 hover:text-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 dark:hover:text-red-400"
            >
              Cancel transfer
            </button>
          </motion.div>
        )}

        {!s.awaitingVerify && s.state === "complete" && (
          <motion.div key="complete" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.32, ease: "easeOut" }} className="p-7 sm:p-9 text-center">
            <div className="flex justify-center mb-3">
              <CometDial value={100} completed size={184} label="Transfer complete" />
            </div>
            <h3 className="font-[family-name:var(--font-instrument)] font-semibold text-[22px] tracking-[-0.025em] text-[var(--ink)] mb-1">
              {s.role === "receiver" ? "Files received" : "Transfer complete"}
            </h3>
            <p className="text-sm text-[var(--muted)] mb-5 max-w-[28ch] mx-auto">
              {s.role === "receiver"
                ? "Downloads started on this device. You can close this tab."
                : "Your files were delivered peer-to-peer. Nothing stayed on a server."}
            </p>
            <ul className="text-left space-y-2 mb-6 max-h-36 overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--accent-soft)] p-3">
              {s.files.map((f) => (
                <li key={f.name} className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-[var(--ink)] truncate">{f.name}</span>
                  <span className="text-xs text-[var(--accent)] shrink-0 tabular-nums">{formatBytes(f.size)}</span>
                </li>
              ))}
            </ul>
            <SpecularButton size="md" radius={12} tint="#635bff" tintOpacity={0.98} textColor="#ffffff" lineColor="#c4b5fd" baseColor="#4c1d95" intensity={1.1} idleIntensity={0.4} className="w-full" onClick={s.reset}>
              {s.role === "receiver" ? "Done" : "Send more files"}
            </SpecularButton>
          </motion.div>
        )}

        {!s.awaitingVerify && s.state === "error" && (
          <motion.div key="error" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="p-6 sm:p-8 text-center">
            <div className="w-12 h-12 rounded-full bg-red-500/15 flex items-center justify-center mx-auto mb-4">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" className="text-red-500">
                <path d="M12 8v5M12 16h.01" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </div>
            <h3 className="font-medium text-[var(--ink)] mb-1">{s.errorTitle}</h3>
            <p className="text-sm text-[var(--muted)] mb-6">{s.errorDetail}</p>
            <SpecularButton size="md" radius={12} tint="#635bff" tintOpacity={0.98} textColor="#ffffff" lineColor="#c4b5fd" baseColor="#4c1d95" intensity={1.1} idleIntensity={0.4} onClick={s.reset}>
              Try again
            </SpecularButton>
          </motion.div>
        )}

        {!s.awaitingVerify && s.state === "idle" && !joinRequest && (
          <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="p-6 sm:p-8 text-center">
            <p className="text-sm text-[var(--muted)]">Select files or enter a code to begin.</p>
            <button type="button" onClick={s.reset} className="mt-4 text-sm text-[var(--accent)] hover:opacity-80">Back to home</button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
