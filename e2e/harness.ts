import { readFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser } from 'playwright';

import type { CorsOriginOption } from '../src/collector/security.ts';
import { createCollector, type Collector } from '../src/collector/server.ts';
import { instrument } from '../src/core/instrument.ts';
import { buildManifest, type Manifest } from '../src/core/manifest.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_RUNTIME_PATH = resolve(REPO_ROOT, 'dist/runtime.js');

const DEFAULT_APP_SOURCE = `
export function evaluateDiscount(isVip) {
  if (isVip) {
    return 'vip-discount';
  }
  return 'standard-price';
}
`;

export interface CrossOriginHarnessOptions {
  readonly buildId?: string;
  readonly corsOrigin?: CorsOriginOption;
  readonly now?: () => number;
}

export interface CrossOriginHarness {
  readonly appUrl: string;
  readonly collector: Collector;
  readonly manifest: Manifest;
  readonly browser: Browser;
  readonly close: () => Promise<void>;
}

function sendResponse(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
): void {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function closeAppServer(server: Server): Promise<void> {
  return new Promise<void>((resolveClose) => {
    server.closeAllConnections();
    server.close(() => {
      resolveClose();
    });
  });
}

async function startAppServer(
  runtimeCode: string,
  instrumentedAppCode: string,
): Promise<{ readonly server: Server; readonly url: string }> {
  const html = `<!doctype html>
<html>
  <head><meta charset="utf-8"></head>
  <body>
    <script type="module">
      import * as runtime from '/runtime.js';
      import * as app from '/app.js';
      globalThis.__e2e = { runtime, app };
    </script>
  </body>
</html>`;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/') {
      sendResponse(res, 200, 'text/html; charset=utf-8', html);
      return;
    }
    if (pathname === '/runtime.js') {
      sendResponse(res, 200, 'text/javascript; charset=utf-8', runtimeCode);
      return;
    }
    if (pathname === '/app.js') {
      sendResponse(
        res,
        200,
        'text/javascript; charset=utf-8',
        instrumentedAppCode,
      );
      return;
    }
    sendResponse(res, 404, 'text/plain; charset=utf-8', 'Not found');
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${String(address.port)}` };
}

export async function startCrossOriginHarness(
  options: CrossOriginHarnessOptions = {},
): Promise<CrossOriginHarness> {
  const instrumented = instrument(DEFAULT_APP_SOURCE, 'src/checkout.ts', {
    runtimeImport: '/runtime.js',
  });
  if (!instrumented.ok) {
    throw new Error('Failed to instrument E2E fixture source');
  }

  const manifest = buildManifest(
    instrumented.value.probes,
    options.buildId !== undefined ? { buildId: options.buildId } : undefined,
  );
  const runtimeCode = await readFile(DIST_RUNTIME_PATH, 'utf8');
  const cleanups: (() => Promise<void>)[] = [];
  const close = async (): Promise<void> => {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  };

  try {
    const app = await startAppServer(runtimeCode, instrumented.value.code);
    cleanups.push(() => closeAppServer(app.server));

    const collector = await createCollector({
      port: 0,
      dbPath: ':memory:',
      corsOrigin: options.corsOrigin ?? app.url,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    cleanups.push(() => collector.close());
    collector.ingestManifest(manifest);

    const browser = await chromium.launch();
    cleanups.push(() => browser.close());

    return {
      appUrl: app.url,
      collector,
      manifest,
      browser,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
