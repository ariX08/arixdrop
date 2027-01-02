# AriXDrop

Peer-to-peer file transfer between browsers. The separate Cloudflare signaling Worker creates and protects short-lived rooms, then relays only WebRTC connection metadata. File contents travel directly between the two devices over an encrypted WebRTC DataChannel; the signaling Worker does not receive or store files.

## Stack

| Layer | Technology | Role |
|---|---|---|
| Frontend | Next.js + React | Room UI and file selection |
| Signaling service | [ariX08/arixdrop-signaling](https://github.com/ariX08/arixdrop-signaling) | Room creation, invitation authentication, expiry, rate limits and WebRTC signaling |
| Room state and limits | Cloudflare Durable Objects with SQLite storage | Short-lived room credentials and shared rate-limit counters |
| File transfer | WebRTC DataChannel | Browser-to-browser file data |
| Receiver storage | Origin Private File System (OPFS), where supported | Disk-backed receiving for large files |

The authoritative signaling Worker lives in **ariX08/arixdrop-signaling**. Do not deploy the legacy `worker/` folder in this frontend repository as the production signaling service.

## Local frontend development

1. Copy `.env.example` to `.env.local`.
2. Set a Cloudflare Turnstile **test site key** in `NEXT_PUBLIC_TURNSTILE_SITE_KEY`.
3. Set `NEXT_PUBLIC_SIGNALING_URL=ws://localhost:8787/ws` to use the locally running signaling Worker, or use the deployed Worker URL for an integration test.
4. Run the frontend:

~~~bash
npm install
npm run dev
~~~

The frontend listens on `http://localhost:3000`.

To run the signaling service locally, follow the instructions in the [signaling repository README](https://github.com/ariX08/arixdrop-signaling). Its local `.dev.vars` should allow `http://localhost:3000` and use the matching Turnstile test secret.

## Production frontend deployment

Deploy this repository to Vercel.

In Vercel → Project → Settings → Environment Variables, set:

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_SIGNALING_URL` | `wss://arixdrop-signaling.<your-workers-subdomain>.workers.dev/ws` |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Public Turnstile site key |

The frontend derives the HTTPS room-creation endpoint (`/api/rooms`) from `NEXT_PUBLIC_SIGNALING_URL`. Do not put the Turnstile secret in Vercel or in a `NEXT_PUBLIC_*` variable.

Redeploy the Vercel frontend after changing its environment variables.

## Signaling Worker deployment

The Worker is deployed from the separate [ariX08/arixdrop-signaling repository](https://github.com/ariX08/arixdrop-signaling), not from this repository.

Follow that repository's README for Cloudflare Git integration, Durable Object migrations, Worker variables, secrets, logs, and deployment. The production Worker requires:

- `APP_ORIGINS`: exact comma-separated frontend origins.
- `TURNSTILE_SECRET_KEY`: Secret for the same Turnstile widget whose public site key is configured in Vercel.

The allowed origin must match the frontend's origin exactly, including the scheme. Do not include a path or wildcard.

## Room and invitation security

- Room invitations are **24 characters** from the unambiguous alphanumeric alphabet `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`.
- New rooms always receive 24-character codes. The frontend temporarily accepts 12-character invitations from rooms that were already open during deployment; those rooms keep their original 15-minute expiry.
- The Worker creates rooms explicitly. Guessing a valid-format code never creates a room.
- The sender receives a separate private credential; the receiver uses the invitation code.
- The Worker stores SHA-256 digests of the generated credentials and verifies them before relaying signaling.
- Rooms expire after 15 minutes using a server-owned expiry timestamp.
- Invitation codes are placed in the URL fragment (`/#room=...`) so they are not sent in the page's HTTP request or ordinary referrer headers.
- The Worker relays only authenticated offer/answer/ICE metadata. File bytes remain on the WebRTC DataChannel.

The active signaling limits are:

| Operation | Global limit | Per-IP limit |
|---|---:|---:|
| Room creation | 20 per 10 minutes | 3 per 10 minutes |
| Room-code join attempts | 120 per minute | 8 per minute |
| Authenticated signaling messages | Not separately global-capped | 300 per minute per connected peer |

Global limits are shared across all users and IP addresses. Reaching a global limit temporarily rejects that operation for everyone until its fixed time window resets.

The signaling repository README documents the active implementation and deployment details. Keep that repository and this frontend repository on compatible releases when deploying.

## License

MIT
