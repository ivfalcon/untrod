# Production Deployment

Running `untrod` in production has three moving parts: emitting a **Manifest** in CI, delivering **Flush** payloads from your runtime, and running a persistent **Collector** with authentication and CORS locked down.

## 1. Run `untrod serve`

Use `untrod serve` (not `untrod dev`) outside local development. It disables CORS by default unless you pass explicit `--cors-origin` flags, and reads `UNTROD_API_KEY` from the environment to protect `/api/manifests`, `/api/report`, and `/api/files` with constant-time Bearer token verification.

**How storage works:** `untrod serve` creates and initializes the SQLite file at `--db` automatically using Node's built-in `node:sqlite` — no external database server is required. It stores deduplicated state per build, **Branch Hash**, and **Tenant** (not a log per request), so disk usage stays bounded. Run a single Collector process against a persistent disk volume.

```bash
export UNTROD_API_KEY="$(openssl rand -hex 32)"

pnpm exec untrod serve \
  --host 0.0.0.0 \
  --port 4100 \
  --db /var/lib/untrod/untrod.sqlite \
  --root /srv/app \
  --cors-origin https://app.example.com
```

See [`.env.example`](../.env.example) for the environment variable template.

### Key security settings

- **`UNTROD_API_KEY`**: Protects `POST /api/manifests`, `GET /api/report`, and `GET /api/files`. Opening the Web Viewer (`GET /`) prompts for this key in a browser modal and keeps it in session storage for that tab.
- **`--cors-origin`**: Repeat `--cors-origin <url>` for multiple frontend origins, or omit it to disable cross-origin access. Avoid `"*"` in production unless flushes are strictly public.
- **`--require-flush-auth`**: By default, `POST /api/flushes` is unauthenticated so browsers can send CORS-safelisted `text/plain` `fetch` flushes without custom headers or preflight requests. Pass `--require-flush-auth` when only backend services or an authenticated proxy post flushes (requires `UNTROD_API_KEY`).
- **Source files (`--root`)**: The Collector reads source files only if they appear in the ingested Manifest and resolve inside `--root` after `realpath` checks. If you do not mount source code on the Collector host, the Web Viewer automatically switches to a sortable tabular report.
- **TLS**: Terminate HTTPS in front of `untrod serve` with your reverse proxy (Caddy, Nginx, Cloudflare, or a load balancer).

## 2. Upload the Manifest in CI

Every production build produces `.untrod/manifest.json` outside your bundle directory. Upload it to the Collector before deploying the new build so incoming flushes never hit a `404 Unknown buildId`.

```bash
curl -fsS -X POST https://untrod.example.com/api/manifests \
  -H "Authorization: Bearer ${UNTROD_API_KEY}" \
  -H "Content-Type: application/json" \
  --data-binary @.untrod/manifest.json
```

Keep `.untrod/manifest.json` private — do not serve it from your public static bucket.

## 3. Choose a Runtime Transport

### Option A: Built-in `createHttpTransport`

Use `createHttpTransport` when your app can post directly to your Collector. It sends cross-origin Flushes via `fetch(..., { method: 'POST', headers: { 'content-type': 'text/plain' }, keepalive: body.length <= 45_000 })` (avoiding CORS preflights), falling back to `navigator.sendBeacon` with a plain string only when `fetch` is unavailable.

```ts
import { createHttpTransport, initUntrod } from 'untrod/runtime';

initUntrod({
  transport: createHttpTransport('https://untrod.example.com/api/flushes'),
  tenant: () => currentUser?.orgId,
  sampleRate: 0.25, // sample 25% of sessions
  flushIntervalMs: 60_000, // optional periodic flush in addition to pagehide / visibilitychange
});
```

If you pass custom `headers` (for example, `Authorization: Bearer ...` from a Node service with `--require-flush-auth`), `createHttpTransport` always uses `fetch` and never falls back to `sendBeacon`.

### Option B: Custom `Transport` Callback

If your browser app has a strict `connect-src` CSP or already sends telemetry through a first-party endpoint, pass a `Transport` function instead of importing `createHttpTransport`. Bundlers tree-shake `createHttpTransport` out completely, keeping the core runtime under `1.5 KB` gzipped.

```ts
import { initUntrod } from 'untrod/runtime';

const untrod = initUntrod({
  tenant: () => currentOrg.id,
  transport: async (payload) => {
    await fetch('/telemetry/untrod', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    });
  },
});

// Optional manual flush or cleanup (for example, in tests or SPA teardown):
// untrod.flush();
// untrod.dispose();
```

Your backend proxy can then forward each `{ buildId, bitset, tenant? }` payload to `POST /api/flushes` on the Collector.

## 4. Verify the Deployment

Check that the Collector is up, then trigger a session in your deployed app and confirm hits appear in the Web Viewer:

```bash
curl -fsS https://untrod.example.com/api/health
# {"ok":true}
```

Open `https://untrod.example.com` in your browser, unlock it with `UNTROD_API_KEY`, and verify that your latest `buildId` and Warm Branches appear.

## Operational Notes

- **SQLite persistence**: `untrod serve` enables WAL mode and a `5000 ms` busy timeout on `node:sqlite`. Back up the database file with standard SQLite backup tools or volume snapshots.
- **Payload limits**: By default, the Collector rejects Flush bodies over `256 KiB` and Manifest bodies over `10 MiB` with `413`.

## Next Steps

- Understand how **Branch Hash** and 7-day maturity work across deploys in [Core Concepts](./concepts.md).
- Review all CLI flags, HTTP endpoints, and payload schemas in [API, CLI & Schema Reference](./reference.md).
