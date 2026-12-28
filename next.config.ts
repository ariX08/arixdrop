import type { NextConfig } from "next";

const signalingSources = new Set<string>();
const configuredSignalingUrl = process.env.NEXT_PUBLIC_SIGNALING_URL?.trim();

if (configuredSignalingUrl) {
  try {
    const signaling = new URL(configuredSignalingUrl);
    signalingSources.add(signaling.origin);
    if (signaling.protocol === "wss:") {
      signalingSources.add("https://" + signaling.host);
    } else if (signaling.protocol === "ws:") {
      signalingSources.add("http://" + signaling.host);
    }
  } catch {
    // The client reports an invalid URL; do not loosen the policy to compensate.
  }
}

if (process.env.NODE_ENV === "development") {
  signalingSources.add("ws://localhost:3000");
  signalingSources.add("http://localhost:8787");
}

const connectSources = [
  "'self'",
  "https://challenges.cloudflare.com",
  ...signalingSources,
].join(" ");

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com" +
    (process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""),
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src " + connectSources,
  "frame-src https://challenges.cloudflare.com",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "X-Permitted-Cross-Domain-Policies", value: "none" },
  ...(process.env.NODE_ENV === "production"
    ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }]
    : []),
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
