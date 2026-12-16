import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

import { decodeBitset, hasHit } from '../core/bitset.ts';
import { parseManifest, type Manifest } from '../core/manifest.ts';
import { DEFAULT_DB_PATH, DEFAULT_HOST, DEFAULT_PORT } from './defaults.ts';
import {
  buildFileReport,
  buildReport,
  emptyReport,
  parseFlushPayload,
  parseReportQuery,
  type IngestManifestResult,
} from './report.ts';
import {
  createApiKeyVerifier,
  readBoundedBody,
  readContainedSourceFile,
  resolveCorsHeaders,
  SECURITY_HEADERS,
  type CorsOriginOption,
} from './security.ts';
import { openCollectorStore, type CollectorStore } from './store.ts';
import { loadViewerScript, VIEWER_CSS, VIEWER_HTML } from './viewer-assets.ts';

export { DEFAULT_DB_PATH, DEFAULT_HOST, DEFAULT_PORT } from './defaults.ts';
const DEFAULT_MAX_FLUSH_BYTES = 256 * 1024;
const DEFAULT_MAX_MANIFEST_BYTES = 10 * 1024 * 1024;

export interface CollectorOptions {
  /** TCP port to bind; `0` selects an ephemeral port. Defaults to `4100`. */
  readonly port?: number;
  /** Interface host to bind. Defaults to `'127.0.0.1'`. */
  readonly host?: string;
  /** SQLite file path or `':memory:'`. Defaults to `'.untrod/untrod.sqlite'`. */
  readonly dbPath?: string;
  /** Root directory for `GET /api/files` source reads (`realpath`-contained). Defaults to `process.cwd()`. */
  readonly rootDir?: string;
  /** Shared API key protecting manifests, report, and file reads (timing-safe SHA-256). */
  readonly apiKey?: string;
  /** When `true`, also requires Bearer auth on `POST /api/flushes`. Requires non-empty `apiKey`. Defaults to `false`. */
  readonly requireFlushAuth?: boolean;
  /** CORS policy: `false` (default), `true` (reflect origin), `'*'`, origin string, or allowlist. */
  readonly corsOrigin?: CorsOriginOption;
  /** Maximum Flush request body size in bytes before returning `413`. Defaults to `262144` (256 KiB). */
  readonly maxFlushBytes?: number;
  /** Maximum Manifest request body size in bytes before returning `413`. Defaults to `10485760` (10 MiB). */
  readonly maxManifestBytes?: number;
  /** Injectable authoritative clock returning epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface Collector {
  /** Base HTTP URL of the listening Collector (e.g. `http://127.0.0.1:4100`). */
  readonly url: string;
  /** Bound TCP port (resolved when `port: 0` is configured). */
  readonly port: number;
  /** Upserts a validated Manifest directly into the Collector store. */
  ingestManifest(manifest: Manifest): IngestManifestResult;
  /** Stops the HTTP server and closes the SQLite database cleanly. Idempotent. */
  close(): Promise<void>;
}

interface NormalizedCollectorOptions {
  readonly port: number;
  readonly host: string;
  readonly dbPath: string;
  readonly rootDir: string;
  readonly apiKey: string | undefined;
  readonly requireFlushAuth: boolean;
  readonly corsOrigin: CorsOriginOption;
  readonly maxFlushBytes: number;
  readonly maxManifestBytes: number;
  readonly now: () => number;
}

function requireNonEmptyString(name: string, rawValue: string): string {
  const value = rawValue.trim();
  if (value.length === 0) {
    throw new RangeError(`${name} must be a non-empty string`);
  }
  return value;
}

function validatePositiveByteLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(
      `${name} must be a positive safe integer, received ${String(value)}`,
    );
  }
}

function normalizeCollectorOptions(
  options: CollectorOptions = {},
): NormalizedCollectorOptions {
  const port = options.port ?? DEFAULT_PORT;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(
      `port must be an integer between 0 and 65535, received ${String(port)}`,
    );
  }

  const host = requireNonEmptyString('host', options.host ?? DEFAULT_HOST);
  const dbPath = requireNonEmptyString(
    'dbPath',
    options.dbPath ?? DEFAULT_DB_PATH,
  );
  const rootDir = requireNonEmptyString(
    'rootDir',
    options.rootDir ?? process.cwd(),
  );

  if (options.apiKey !== undefined && options.apiKey.trim().length === 0) {
    throw new RangeError('apiKey must be a non-empty string when provided');
  }
  const apiKey = options.apiKey;
  const requireFlushAuth = options.requireFlushAuth ?? false;
  if (requireFlushAuth && apiKey === undefined) {
    throw new RangeError(
      'requireFlushAuth requires a non-empty apiKey to be configured',
    );
  }

  const maxFlushBytes = options.maxFlushBytes ?? DEFAULT_MAX_FLUSH_BYTES;
  const maxManifestBytes =
    options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
  validatePositiveByteLimit('maxFlushBytes', maxFlushBytes);
  validatePositiveByteLimit('maxManifestBytes', maxManifestBytes);

  return {
    port,
    host,
    dbPath,
    rootDir,
    apiKey,
    requireFlushAuth,
    corsOrigin: options.corsOrigin ?? false,
    maxFlushBytes,
    maxManifestBytes,
    now: options.now ?? Date.now,
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...extraHeaders,
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

function sendStaticAsset(
  res: ServerResponse,
  contentType: string,
  body: string,
): void {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-cache',
  });
  res.end(body);
}

function collectHitProbeIds(bitset: Uint8Array, probeCount: number): number[] {
  const hits: number[] = [];
  for (let probeId = 0; probeId < probeCount; probeId += 1) {
    if (hasHit(bitset, probeId)) {
      hits.push(probeId);
    }
  }
  return hits;
}

function requiresAuth(
  method: string,
  pathname: string,
  requireFlushAuth: boolean,
): boolean {
  if (method === 'POST' && pathname === '/api/manifests') {
    return true;
  }
  if (
    method === 'GET' &&
    (pathname === '/api/report' || pathname === '/api/files')
  ) {
    return true;
  }
  return requireFlushAuth && method === 'POST' && pathname === '/api/flushes';
}

function sendBodyReadError(
  res: ServerResponse,
  reason: 'payload-too-large' | 'read-error',
  label: string,
  corsHeaders: Readonly<Record<string, string>>,
): void {
  const isTooLarge = reason === 'payload-too-large';
  sendJson(
    res,
    isTooLarge ? 413 : 400,
    {
      ok: false,
      error: isTooLarge
        ? `${label} payload too large`
        : 'Failed to read request body',
    },
    corsHeaders,
  );
}

async function handleManifestPost(
  req: IncomingMessage,
  res: ServerResponse,
  store: CollectorStore,
  config: NormalizedCollectorOptions,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const body = await readBoundedBody(req, config.maxManifestBytes);
  if (!body.ok) {
    sendBodyReadError(res, body.reason, 'Manifest', corsHeaders);
    return;
  }

  const parsed = parseManifest(body.text);
  if (!parsed.ok) {
    sendJson(res, 400, { ok: false, error: parsed.message }, corsHeaders);
    return;
  }

  const result = store.upsertManifest(parsed.value, config.now());
  sendJson(res, 200, { ok: true, ...result }, corsHeaders);
}

async function handleFlushPost(
  req: IncomingMessage,
  res: ServerResponse,
  store: CollectorStore,
  config: NormalizedCollectorOptions,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const body = await readBoundedBody(req, config.maxFlushBytes);
  if (!body.ok) {
    sendBodyReadError(res, body.reason, 'Flush', corsHeaders);
    return;
  }

  const parsed = parseFlushPayload(body.text);
  if (!parsed.ok) {
    sendJson(res, 400, { ok: false, error: parsed.message }, corsHeaders);
    return;
  }

  const probeCount = store.getBuildProbeCount(parsed.value.buildId);
  if (probeCount === null) {
    sendJson(
      res,
      404,
      { ok: false, error: `Unknown buildId: ${parsed.value.buildId}` },
      corsHeaders,
    );
    return;
  }

  const decoded = decodeBitset(parsed.value.bitset, probeCount, {
    allowShorter: true,
  });
  if (!decoded.ok) {
    sendJson(
      res,
      400,
      { ok: false, error: 'Invalid bitset for build probe count' },
      corsHeaders,
    );
    return;
  }

  const hitProbeIds = collectHitProbeIds(decoded.value, probeCount);
  const recordedHits = store.recordFlushHits(
    parsed.value.buildId,
    hitProbeIds,
    parsed.value.tenant,
    config.now(),
  );
  sendJson(res, 200, { ok: true, recordedHits }, corsHeaders);
}

function handleReportGet(
  requestUrl: URL,
  res: ServerResponse,
  store: CollectorStore,
  config: NormalizedCollectorOptions,
  corsHeaders: Readonly<Record<string, string>>,
): void {
  const parsedQuery = parseReportQuery(requestUrl.searchParams);
  if (!parsedQuery.ok) {
    sendJson(res, 400, { ok: false, error: parsedQuery.message }, corsHeaders);
    return;
  }

  const snapshot = store.getBuildSnapshot(parsedQuery.value.buildId);
  if (snapshot === null) {
    if (parsedQuery.value.buildId !== undefined) {
      sendJson(
        res,
        404,
        { ok: false, error: `Unknown buildId: ${parsedQuery.value.buildId}` },
        corsHeaders,
      );
      return;
    }
    sendJson(
      res,
      200,
      emptyReport(parsedQuery.value, config.now()),
      corsHeaders,
    );
    return;
  }

  sendJson(
    res,
    200,
    buildReport(snapshot, parsedQuery.value, config.now()),
    corsHeaders,
  );
}

async function handleFileGet(
  requestUrl: URL,
  res: ServerResponse,
  store: CollectorStore,
  config: NormalizedCollectorOptions,
  corsHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const filePath = requestUrl.searchParams.get('path')?.trim() ?? '';
  if (filePath.length === 0) {
    sendJson(
      res,
      400,
      { ok: false, error: 'Missing required query parameter: path' },
      corsHeaders,
    );
    return;
  }

  const parsedQuery = parseReportQuery(requestUrl.searchParams);
  if (!parsedQuery.ok) {
    sendJson(res, 400, { ok: false, error: parsedQuery.message }, corsHeaders);
    return;
  }

  const snapshot = store.getBuildSnapshot(parsedQuery.value.buildId);
  if (snapshot === null) {
    sendJson(
      res,
      404,
      {
        ok: false,
        error:
          parsedQuery.value.buildId !== undefined
            ? `Unknown buildId: ${parsedQuery.value.buildId}`
            : 'No manifest ingested',
      },
      corsHeaders,
    );
    return;
  }

  const isListedInManifest = snapshot.probes.some(
    (probe) => probe.filePath === filePath,
  );
  if (!isListedInManifest) {
    sendJson(
      res,
      404,
      { ok: false, error: `File not found in manifest: ${filePath}` },
      corsHeaders,
    );
    return;
  }

  const sourceResult = await readContainedSourceFile(config.rootDir, filePath);
  if (!sourceResult.ok && sourceResult.reason === 'outside-root') {
    sendJson(
      res,
      403,
      { ok: false, error: 'Requested file path escapes allowed root' },
      corsHeaders,
    );
    return;
  }

  const source = sourceResult.ok ? sourceResult.source : null;
  sendJson(
    res,
    200,
    buildFileReport(
      snapshot,
      filePath,
      source,
      parsedQuery.value,
      config.now(),
    ),
    corsHeaders,
  );
}

/**
 * Starts a hardened HTTP Collector backed by embedded `node:sqlite`.
 * Throws `RangeError` if configuration options are invalid or unsafe.
 */
export async function createCollector(
  options?: CollectorOptions,
): Promise<Collector> {
  const config = normalizeCollectorOptions(options);
  const store = openCollectorStore(config.dbPath);
  const verifyApiKey =
    config.apiKey !== undefined
      ? createApiKeyVerifier(config.apiKey)
      : undefined;

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Readonly<Record<string, string>>,
  ): Promise<void> => {
    const requestUrl = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        ...SECURITY_HEADERS,
        ...corsHeaders,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Content-Type, Authorization',
      });
      res.end();
      return;
    }

    if (
      verifyApiKey !== undefined &&
      requiresAuth(method, requestUrl.pathname, config.requireFlushAuth) &&
      !verifyApiKey(req.headers.authorization)
    ) {
      sendJson(
        res,
        401,
        { ok: false, error: 'Unauthorized' },
        { ...corsHeaders, 'www-authenticate': 'Bearer' },
      );
      return;
    }

    if (method === 'GET' && requestUrl.pathname === '/') {
      sendStaticAsset(res, 'text/html; charset=utf-8', VIEWER_HTML);
      return;
    }

    if (method === 'GET' && requestUrl.pathname === '/viewer.css') {
      sendStaticAsset(res, 'text/css; charset=utf-8', VIEWER_CSS);
      return;
    }

    if (method === 'GET' && requestUrl.pathname === '/viewer.js') {
      const script = await loadViewerScript();
      sendStaticAsset(res, 'text/javascript; charset=utf-8', script);
      return;
    }

    if (method === 'GET' && requestUrl.pathname === '/api/health') {
      sendJson(res, 200, { ok: true }, corsHeaders);
      return;
    }

    if (method === 'POST' && requestUrl.pathname === '/api/manifests') {
      await handleManifestPost(req, res, store, config, corsHeaders);
      return;
    }

    if (method === 'POST' && requestUrl.pathname === '/api/flushes') {
      await handleFlushPost(req, res, store, config, corsHeaders);
      return;
    }

    if (method === 'GET' && requestUrl.pathname === '/api/report') {
      handleReportGet(requestUrl, res, store, config, corsHeaders);
      return;
    }

    if (method === 'GET' && requestUrl.pathname === '/api/files') {
      await handleFileGet(requestUrl, res, store, config, corsHeaders);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' }, corsHeaders);
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const corsHeaders = resolveCorsHeaders(
      req.headers.origin,
      config.corsOrigin,
    );
    handleRequest(req, res, corsHeaders).catch(() => {
      if (!res.headersSent) {
        sendJson(
          res,
          500,
          { ok: false, error: 'Internal server error' },
          corsHeaders,
        );
      }
    });
  });

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(config.port, config.host, () => {
        server.off('error', rejectListen);
        resolveListen();
      });
    });
  } catch (error) {
    store.close();
    throw error;
  }

  const address = server.address() as AddressInfo;
  const hostForUrl = config.host.includes(':')
    ? `[${config.host}]`
    : config.host;
  const url = `http://${hostForUrl}:${String(address.port)}`;

  let closePromise: Promise<void> | undefined;

  return {
    url,
    port: address.port,
    ingestManifest(manifest: Manifest): IngestManifestResult {
      return store.upsertManifest(manifest, config.now());
    },
    close(): Promise<void> {
      if (closePromise === undefined) {
        closePromise = new Promise<void>((resolveClose) => {
          server.closeAllConnections();
          server.close(() => {
            store.close();
            resolveClose();
          });
        });
      }
      return closePromise;
    },
  };
}
