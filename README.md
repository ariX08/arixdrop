# AriXDrop

Peer-to-peer file transfer between browsers. The Cloudflare Worker creates and protects short-lived rooms, then relays only WebRTC connection metadata. File contents travel directly between the two devices over an encrypted WebRTC DataChannel; the Worker does not receive or store the files.

## Stack

| Layer | Technology | Role |
|---|---|---|
| Frontend | Next.js + React | Room UI and file selection |
| Room/signalling service | Cloudflare Worker + SQLite-backed Durable Objects | Room creation, invitations, expiry, rate limits and WebRTC signalling |
| File transfer | WebRTC DataChannel | Browser-to-browser file data |
| Receiver storage | Origin Private File System (OPFS), where supported | Disk-backed receiving for large files |

## Local development

1. Copy `.env.example` to `.env.local`.
2. Set a valid Turnstile **test site key** in `NEXT_PUBLIC_TURNSTILE_SITE_KEY`.
3. Create `worker/.dev.vars` with:
   - `APP_ORIGINS=http://localhost:3000`
   - `TURNSTILE_SECRET_KEY=<your matching Turnstile test secret>`
4. Run the Worker and frontend in separate terminals:

```bash
npm install
npm run worker:dev
npm run dev
```

The Worker listens locally on `http://localhost:8787` and the frontend on `http://localhost:3000`. The Worker verifies Turnstile server-side. It deliberately fails closed when the origin or secret is not configured.

## Production deployment

The frontend and Worker are separate deployments. Deploy the Worker first, configure its allowlist and secret, then connect Vercel to it.

### 1. Configure the Cloudflare Worker

The checked-in `worker/wrangler.toml` declares two SQLite-backed Durable Object classes. `keep_vars = true` preserves the dashboard-managed `APP_ORIGINS` setting across Wrangler deployments:

- `RoomDO`: one durable object per room. It stores the sender credential hash and expiry, authenticates both peers, caps signalling messages, and closes the room at its server-owned expiry.
- `RateLimiterDO`: applies per-IP room-creation and join-attempt limits.

Deploy from the repository root:

```bash
npm run worker:deploy
```

Set these Worker settings in Cloudflare:

| Setting | Value |
|---|---|
| `APP_ORIGINS` | Exact frontend origins, comma-separated. Example: `https://your-production-domain.example` |
| `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile secret, stored as a Worker secret |

Add each allowed Vercel Preview origin explicitly when you need preview deployments. Do not use `*`, a path, or a broad wildcard. The Worker rejects requests with no Origin or an origin that is not in this list.

Store the Turnstile secret with Wrangler (interactive prompt):

```bash
npx wrangler secret put TURNSTILE_SECRET_KEY --config worker/wrangler.toml
```

Do not put `TURNSTILE_SECRET_KEY` in Vercel, `.env.local`, `wrangler.toml`, or any `NEXT_PUBLIC_*` variable. Turnstile must be verified by the Worker; a browser-side success callback alone is not an authorization check.

### 2. Configure Vercel

In Vercel → Project → Settings → Environment Variables, set:

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_SIGNALING_URL` | `wss://<your-worker-subdomain>.workers.dev/ws` |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Your public Turnstile site key |

The hostname used by the Turnstile widget must be enabled in that Turnstile site configuration. The Worker also checks the Siteverify result's hostname and `create_room` action.

Redeploy the frontend after changing environment variables.

### 3. Allowed origins

Set `APP_ORIGINS` to exact origins, for example:

```text
https://your-production-domain.example,https://your-authorized-preview.example
```

An origin is a scheme + hostname + optional port. Do not include a path. Include only domains that you control. For local development, use `http://localhost:3000` in `worker/.dev.vars`, not in the production Worker configuration.

**Important:** Origin checks and CORS constrain browser-based cross-origin access; they do not authenticate command-line or native clients, because non-browser clients can forge an Origin header. The actual room authorization is the unguessable invitation capability plus the sender-only token, backed by server-side Turnstile verification and rate limits.

## Room and invitation security

1. The sender requests a room. The Worker verifies Turnstile and applies a creation rate limit.
2. The Worker generates a cryptographically random 24-character invitation and a separate sender-only secret.
3. The room is reserved in its Durable Object. A join request for an unknown code returns not found; it never creates a room.
4. The receiver joins with the invitation code. The sender joins with its private sender token.
5. Both peers receive the same absolute expiry timestamp from the Worker. Their countdowns are calculated against that timestamp rather than starting independent 15-minute timers.
6. The Worker relays only authenticated offer/answer/ICE messages. File bytes stay on the WebRTC DataChannel.
7. The Durable Object alarm closes the room at expiry. When the sender disconnects or resets the session, the Worker revokes the room immediately. A recipient can reconnect while the sender remains present. Reconnecting does not extend the room lifetime.

Invitations are placed in the URL fragment (`/#room=...`) so the code is not sent as part of the page's HTTP request or normal referrer.

## Deployment notes

- The Worker and Vercel frontend must use the same intended production/preview origin allowlist.
- A missing `APP_ORIGINS` or `TURNSTILE_SECRET_KEY` is a configuration failure, not an open development mode.
- Preview deployments are not automatically trusted; add the exact preview origin you intend to use.
- The Worker handles signalling only. Do not add file-upload endpoints to this service.

## License

MIT
