import type { FlushPayload, Transport } from './runtime.ts';

export interface HttpTransportOptions {
  /** Additional HTTP headers; forces `fetch` (never falls back to `sendBeacon`). */
  readonly headers?: Readonly<Record<string, string>>;
}

interface NormalizedTransportHeaders {
  readonly headers: Readonly<Record<string, string>>;
  readonly hasCustomHeaders: boolean;
}

interface NavigatorWithBeacon {
  readonly sendBeacon?: (url: string, data?: string) => boolean;
}

interface BeaconGlobals {
  readonly navigator?: NavigatorWithBeacon;
}

const PLAIN_TEXT_CONTENT_TYPE = 'text/plain';
const MAX_KEEPALIVE_BODY_LENGTH = 45_000;

function normalizeHeaders(
  rawHeaders?: Readonly<Record<string, string>>,
): NormalizedTransportHeaders {
  const entries = rawHeaders === undefined ? [] : Object.entries(rawHeaders);
  const headers: Record<string, string> = {
    'content-type': PLAIN_TEXT_CONTENT_TYPE,
  };

  for (const [key, value] of entries) {
    headers[key.toLowerCase()] = value;
  }

  return { headers, hasCustomHeaders: entries.length > 0 };
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function safeSendBeacon(endpoint: string, body: string): boolean {
  const nav = (globalThis as BeaconGlobals).navigator;
  if (nav === undefined || typeof nav.sendBeacon !== 'function') {
    return false;
  }
  try {
    return nav.sendBeacon(endpoint, body);
  } catch {
    return false;
  }
}

async function sendWithFetch(
  endpoint: string,
  body: string,
  headers: Readonly<Record<string, string>>,
): Promise<void> {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body,
    keepalive: body.length <= MAX_KEEPALIVE_BODY_LENGTH,
  });
  if (isTransientHttpStatus(response.status)) {
    throw new Error(
      `Untrod flush failed with transient status ${String(response.status)}`,
    );
  }
}

/**
 * Creates a tree-shakeable HTTP `Transport` for `initUntrod`.
 * Sends cross-origin Flushes via `fetch` with `content-type: text/plain` (no CORS preflight)
 * and `keepalive` when the serialized body is `<= 45,000` characters.
 * Falls back to `navigator.sendBeacon` with a plain string only when `fetch` is unavailable
 * and no custom headers are configured.
 * Throws `RangeError` if `endpoint` is blank.
 */
export function createHttpTransport(
  endpoint: string,
  options?: HttpTransportOptions,
): Transport {
  const trimmedEndpoint = endpoint.trim();
  if (trimmedEndpoint.length === 0) {
    throw new RangeError('endpoint must be a non-empty URL string');
  }

  const { headers, hasCustomHeaders } = normalizeHeaders(options?.headers);

  return async (payload: FlushPayload): Promise<void> => {
    const body = JSON.stringify(payload);
    if (typeof fetch === 'function') {
      await sendWithFetch(trimmedEndpoint, body, headers);
      return;
    }
    if (!hasCustomHeaders && safeSendBeacon(trimmedEndpoint, body)) {
      return;
    }
    throw new Error(
      'Untrod flush failed: no supported HTTP transport available',
    );
  };
}
