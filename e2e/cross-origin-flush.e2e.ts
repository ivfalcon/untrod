import { afterEach, describe, expect, test, vi } from 'vitest';

import type { CollectorReport } from '../src/collector/index.ts';
import type * as UntrodRuntime from '../src/runtime/index.ts';
import { startCrossOriginHarness, type CrossOriginHarness } from './harness.ts';

const BASE_TIME_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

interface BrowserE2EBridge {
  readonly runtime: typeof UntrodRuntime;
  readonly app: {
    readonly evaluateDiscount: (isVip: boolean) => string;
  };
  handle?: UntrodRuntime.UntrodHandle;
  lastFlushPromise?: Promise<void>;
  transportCallCount?: number;
}

interface E2EWindow {
  readonly __e2e?: BrowserE2EBridge;
}

const activeHarnesses: CrossOriginHarness[] = [];

async function createHarness(
  options?: Parameters<typeof startCrossOriginHarness>[0],
): Promise<CrossOriginHarness> {
  const harness = await startCrossOriginHarness(options);
  activeHarnesses.push(harness);
  return harness;
}

async function openAppPage(harness: CrossOriginHarness) {
  const page = await harness.browser.newPage();
  await page.goto(harness.appUrl);
  await page.waitForFunction(
    () => (globalThis as E2EWindow).__e2e !== undefined,
  );
  return page;
}

type AppPage = Awaited<ReturnType<typeof openAppPage>>;

async function initAndFlush(
  page: AppPage,
  options: {
    readonly flushUrl: string;
    readonly buildId: string;
    readonly probeCount: number;
  },
): Promise<void> {
  await page.evaluate(({ flushUrl, buildId, probeCount }) => {
    const bridge = (globalThis as E2EWindow).__e2e;
    if (!bridge) {
      throw new Error('Missing E2E bridge');
    }
    const baseTransport = bridge.runtime.createHttpTransport(flushUrl);
    bridge.transportCallCount = 0;
    const trackedTransport: UntrodRuntime.Transport = (payload) => {
      bridge.transportCallCount = (bridge.transportCallCount ?? 0) + 1;
      const promise = Promise.resolve(baseTransport(payload));
      bridge.lastFlushPromise = promise;
      return promise;
    };
    bridge.handle = bridge.runtime.initUntrod({
      transport: trackedTransport,
      buildId,
      probeCount,
    });
    bridge.app.evaluateDiscount(true);
    bridge.handle.flush();
  }, options);
}

async function settleAndFlushAgain(page: AppPage): Promise<number> {
  return page.evaluate(async () => {
    const bridge = (globalThis as E2EWindow).__e2e;
    await bridge?.lastFlushPromise?.catch(() => undefined);
    await Promise.resolve();
    bridge?.handle?.flush();
    return bridge?.transportCallCount ?? 0;
  });
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    await harness?.close();
  }
});

describe('cross-origin browser Flush E2E', () => {
  describe('when an instrumented app flushes to a Collector on another origin', () => {
    test('should deliver hits with text/plain, zero OPTIONS preflights, and update GET /api/report', async () => {
      const harness = await createHarness({
        corsOrigin: '*',
        now: () => BASE_TIME_MS,
      });
      const page = await openAppPage(harness);
      const collectorRequests: {
        readonly method: string;
        readonly contentType: string | undefined;
      }[] = [];

      page.on('request', (request) => {
        if (request.url().startsWith(harness.collector.url)) {
          collectorRequests.push({
            method: request.method(),
            contentType: request.headers()['content-type'],
          });
        }
      });

      const responsePromise = page.waitForResponse(
        (res) =>
          res.url() === `${harness.collector.url}/api/flushes` &&
          res.request().method() === 'POST',
      );

      await initAndFlush(page, {
        flushUrl: `${harness.collector.url}/api/flushes`,
        buildId: harness.manifest.buildId,
        probeCount: harness.manifest.probes.length,
      });

      const flushResponse = await responsePromise;
      expect(flushResponse.status()).toBe(200);
      expect(collectorRequests).toEqual([
        { method: 'POST', contentType: 'text/plain' },
      ]);

      const reportRes = await fetch(`${harness.collector.url}/api/report`);
      expect(reportRes.status).toBe(200);
      const report = (await reportRes.json()) as CollectorReport;
      expect(report.files).toEqual([
        {
          filePath: 'src/checkout.ts',
          totalBranches: 2,
          coldBranches: 1,
          matureColdBranches: 0,
          warmBranches: 1,
        },
      ]);
    });
  });

  describe('when the Collector rejects a Flush with a permanent 404', () => {
    test('should not roll back dirty state or retry on subsequent flushes', async () => {
      const harness = await createHarness({ now: () => BASE_TIME_MS });
      const page = await openAppPage(harness);
      let flushPostCount = 0;

      page.on('request', (request) => {
        if (
          request.url() === `${harness.collector.url}/api/flushes` &&
          request.method() === 'POST'
        ) {
          flushPostCount += 1;
        }
      });

      const firstResponsePromise = page.waitForResponse(
        (res) => res.url() === `${harness.collector.url}/api/flushes`,
      );

      await initAndFlush(page, {
        flushUrl: `${harness.collector.url}/api/flushes`,
        buildId: 'nonexistent-build-id',
        probeCount: 2,
      });

      const firstResponse = await firstResponsePromise;
      expect(firstResponse.status()).toBe(404);

      const transportCallCount = await settleAndFlushAgain(page);

      expect(transportCallCount).toBe(1);
      expect(flushPostCount).toBe(1);
    });
  });

  describe('when the Collector fails transiently with 500 and then recovers', () => {
    test('should expose 500 via CORS, roll back dirty state, and deliver hits on retry', async () => {
      const nowMock = vi.fn(() => BASE_TIME_MS);
      const harness = await createHarness({ now: nowMock });
      const page = await openAppPage(harness);
      const consoleErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });

      nowMock.mockImplementationOnce(() => {
        throw new Error('transient collector failure');
      });
      const failedResponsePromise = page.waitForResponse(
        (res) => res.url() === `${harness.collector.url}/api/flushes`,
      );

      await initAndFlush(page, {
        flushUrl: `${harness.collector.url}/api/flushes`,
        buildId: harness.manifest.buildId,
        probeCount: harness.manifest.probes.length,
      });

      const failedResponse = await failedResponsePromise;
      expect(failedResponse.status()).toBe(500);
      expect(failedResponse.headers()['access-control-allow-origin']).toBe(
        harness.appUrl,
      );
      expect(
        consoleErrors.filter((msg) => msg.toLowerCase().includes('cors')),
      ).toEqual([]);

      // Collector has recovered; flushing without new hits must retry via dirty rollback.
      const retryResponsePromise = page.waitForResponse(
        (res) => res.url() === `${harness.collector.url}/api/flushes`,
      );

      await settleAndFlushAgain(page);

      const retryResponse = await retryResponsePromise;
      expect(retryResponse.status()).toBe(200);

      const reportRes = await fetch(`${harness.collector.url}/api/report`);
      const report = (await reportRes.json()) as CollectorReport;
      expect(report.files[0]?.warmBranches).toBe(1);
    });
  });

  describe('when the serialized Flush body exceeds the 45,000-char keepalive threshold', () => {
    test('should succeed in Chromium above the 64 KiB keepalive ceiling without browser rejection', async () => {
      // A 70,000-char buildId exceeds Chromium's 64 KiB keepalive cap, proving keepalive is disabled.
      const largeBuildId = 'b'.repeat(70_000);
      const harness = await createHarness({
        buildId: largeBuildId,
        now: () => BASE_TIME_MS,
      });
      const page = await openAppPage(harness);

      const responsePromise = page.waitForResponse(
        (res) => res.url() === `${harness.collector.url}/api/flushes`,
      );

      await initAndFlush(page, {
        flushUrl: `${harness.collector.url}/api/flushes`,
        buildId: largeBuildId,
        probeCount: harness.manifest.probes.length,
      });

      const response = await responsePromise;
      expect(response.status()).toBe(200);
    });
  });
});
