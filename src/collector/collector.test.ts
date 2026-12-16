import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { createBitset, encodeBitset, recordHit } from '../core/bitset.ts';
import { instrument } from '../core/instrument.ts';
import { buildManifest, type Manifest } from '../core/manifest.ts';
import { createHttpTransport } from '../runtime/http-transport.ts';
import { __utd, initUntrod } from '../runtime/runtime.ts';
import {
  createCollector,
  type Collector,
  type CollectorOptions,
  type CollectorReport,
  type FileReport,
} from './index.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TIME_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

const activeCollectors: Collector[] = [];
const tempDirs: string[] = [];

async function startCollector(
  options: CollectorOptions = {},
): Promise<Collector> {
  const collector = await createCollector({
    port: 0,
    dbPath: ':memory:',
    now: () => BASE_TIME_MS,
    ...options,
  });
  activeCollectors.push(collector);
  return collector;
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'untrod-collector-'));
  tempDirs.push(dir);
  return dir;
}

function instrumentFixture(
  source: string,
  filePath: string,
  buildId?: string,
): { readonly code: string; readonly manifest: Manifest } {
  const result = instrument(source, filePath, { runtimeImport: false });
  if (!result.ok) {
    throw new Error(`Expected valid fixture source for ${filePath}`);
  }
  const manifest = buildManifest(
    result.value.probes,
    buildId !== undefined ? { buildId } : undefined,
  );
  return { code: result.value.code, manifest };
}

afterEach(async () => {
  while (activeCollectors.length > 0) {
    const collector = activeCollectors.pop();
    await collector?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('createCollector', () => {
  describe('when started with default in-memory options', () => {
    test('should serve GET /api/health with security headers and an empty report before any manifest is ingested', async () => {
      const collector = await startCollector();

      expect(collector.port).toBeGreaterThan(0);
      expect(collector.url).toBe(`http://127.0.0.1:${String(collector.port)}`);

      const healthRes = await fetch(`${collector.url}/api/health`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(healthRes.headers.get('content-security-policy')).toContain(
        "script-src 'self'",
      );
      expect(await healthRes.json()).toEqual({ ok: true });

      const reportRes = await fetch(`${collector.url}/api/report`);
      expect(reportRes.status).toBe(200);
      expect(await reportRes.json()).toEqual({
        buildId: null,
        generatedAt: BASE_TIME_MS,
        window: 'all',
        tenant: null,
        coverage: {
          windowDays: null,
          observedDays: 0,
          isComplete: true,
        },
        builds: [],
        tenants: [],
        files: [],
      });

      await collector.close();
      await collector.close();
    });
  });

  describe('when configured with invalid options', () => {
    test('should fail fast with RangeError on invalid port, blank apiKey, or requireFlushAuth without apiKey', async () => {
      await expect(
        createCollector({ port: -1, dbPath: ':memory:' }),
      ).rejects.toThrow(RangeError);
      await expect(
        createCollector({ port: 0, dbPath: ':memory:', apiKey: '   ' }),
      ).rejects.toThrow(RangeError);
      await expect(
        createCollector({
          port: 0,
          dbPath: ':memory:',
          requireFlushAuth: true,
        }),
      ).rejects.toThrow(RangeError);
      await expect(
        createCollector({
          port: 0,
          dbPath: ':memory:',
          maxFlushBytes: 0,
        }),
      ).rejects.toThrow(RangeError);
    });
  });

  describe('when ingesting manifests and flushes end-to-end', () => {
    test('should record runtime hits from instrumented code via createHttpTransport and persist across restarts', async () => {
      const dir = await createTempDir();
      const dbPath = join(dir, 'nested', 'untrod.sqlite');
      const sourceFixture = [
        'export function routePayment(useLegacy) {',
        '  if (useLegacy) {',
        '    return "legacy";',
        '  }',
        '  return "modern";',
        '}',
      ].join('\n');
      const { code, manifest } = instrumentFixture(
        sourceFixture,
        'src/payment.ts',
      );
      expect(manifest.probes).toHaveLength(2);

      const collector = await startCollector({ dbPath });

      const manifestRes = await fetch(`${collector.url}/api/manifests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(manifest),
      });
      expect(manifestRes.status).toBe(200);
      expect(await manifestRes.json()).toEqual({
        ok: true,
        buildId: manifest.buildId,
        probeCount: 2,
      });

      const flushDelivered = new Promise<void>((resolve, reject) => {
        const httpTransport = createHttpTransport(
          `${collector.url}/api/flushes`,
        );
        const handle = initUntrod({
          buildId: manifest.buildId,
          probeCount: manifest.probes.length,
          tenant: 'acme',
          transport: async (payload) => {
            try {
              await httpTransport(payload);
              resolve();
            } catch (error) {
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          },
        });

        // Execute only the non-legacy branch (implicit-else probe).
        const outcome: unknown = runInNewContext(
          `${code.replace('export function', 'function')}\nroutePayment(false);`,
          { __utd },
        );
        expect(outcome).toBe('modern');

        handle.flush();
        handle.dispose();
      });
      await flushDelivered;

      await collector.close();

      // Restart a fresh Collector against the same SQLite file to verify persistence.
      const restarted = await startCollector({ dbPath });
      const reportRes = await fetch(`${restarted.url}/api/report`);
      expect(reportRes.status).toBe(200);
      const report = (await reportRes.json()) as CollectorReport;

      expect(report.buildId).toBe(manifest.buildId);
      expect(report.tenants).toEqual(['acme']);
      expect(report.files).toEqual([
        {
          filePath: 'src/payment.ts',
          totalBranches: 2,
          coldBranches: 1,
          matureColdBranches: 0,
          warmBranches: 1,
        },
      ]);
    });

    test('should reject malformed manifests, invalid flushes, unknown buildIds, and oversized payloads', async () => {
      const collector = await startCollector({
        maxFlushBytes: 128,
        maxManifestBytes: 512,
      });

      const badManifestRes = await fetch(`${collector.url}/api/manifests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: 99, buildId: 'bad', probes: [] }),
      });
      expect(badManifestRes.status).toBe(400);

      const hugeManifestRes = await fetch(`${collector.url}/api/manifests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'x'.repeat(600),
      });
      expect(hugeManifestRes.status).toBe(413);

      const unknownBuildRes = await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ buildId: 'missing-build', bitset: 'AQ' }),
      });
      expect(unknownBuildRes.status).toBe(404);

      const { manifest } = instrumentFixture(
        'if (flag) { run(); }',
        'src/flag.ts',
      );
      collector.ingestManifest(manifest);

      const badBitsetRes = await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ buildId: manifest.buildId, bitset: '!!!' }),
      });
      expect(badBitsetRes.status).toBe(400);

      const badTenantRes = await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buildId: manifest.buildId,
          bitset: encodeBitset(createBitset(manifest.probes.length)),
          tenant: 42,
        }),
      });
      expect(badTenantRes.status).toBe(400);

      const hugeFlushRes = await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buildId: manifest.buildId,
          bitset: 'A'.repeat(200),
        }),
      });
      expect(hugeFlushRes.status).toBe(413);
    });

    test('should upsert Vite dev buildId without erasing firstObservedAt or prior hit history', async () => {
      let currentTime = BASE_TIME_MS;
      const collector = await startCollector({ now: () => currentTime });

      const v1 = instrumentFixture(
        'if (useA) { a(); }',
        'src/dev-feature.ts',
        'dev',
      );
      collector.ingestManifest(v1.manifest);

      const bitset = createBitset(v1.manifest.probes.length);
      recordHit(bitset, 0);
      const flushRes = await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buildId: 'dev',
          bitset: encodeBitset(bitset),
        }),
      });
      expect(flushRes.status).toBe(200);

      // 10 days later, Vite dev re-emits buildId: 'dev' with an extra branch.
      currentTime = BASE_TIME_MS + 10 * DAY_MS;
      const v2 = instrumentFixture(
        'if (useA) { a(); }\nif (useB) { b(); }',
        'src/dev-feature.ts',
        'dev',
      );
      const upsertRes = await fetch(`${collector.url}/api/manifests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(v2.manifest),
      });
      expect(upsertRes.status).toBe(200);

      const reportRes = await fetch(`${collector.url}/api/report`);
      const report = (await reportRes.json()) as CollectorReport;
      expect(report.builds).toEqual([
        {
          buildId: 'dev',
          ingestedAt: BASE_TIME_MS + 10 * DAY_MS,
          probeCount: 4,
        },
      ]);
      expect(report.files).toEqual([
        {
          filePath: 'src/dev-feature.ts',
          totalBranches: 4,
          coldBranches: 3,
          matureColdBranches: 1,
          warmBranches: 1,
        },
      ]);
    });
  });

  describe('when querying across builds, observation windows, and tenants', () => {
    test('should inherit branch history across builds, evaluate maturity and window coverage, and filter by tenant', async () => {
      let currentTime = BASE_TIME_MS;
      const collector = await startCollector({ now: () => currentTime });

      // Explicit unknown buildId returns 404 even when the store is empty.
      const emptyUnknownRes = await fetch(
        `${collector.url}/api/report?buildId=nonexistent`,
      );
      expect(emptyUnknownRes.status).toBe(404);

      const buildA = instrumentFixture(
        'function check(x) {\n  if (x > 0) {\n    return 1;\n  }\n  return 0;\n}',
        'src/check.ts',
      );
      collector.ingestManifest(buildA.manifest);

      // Day 2: tenant acme hits probe 0 (if-consequent).
      currentTime = BASE_TIME_MS + 2 * DAY_MS;
      const acmeBits = createBitset(buildA.manifest.probes.length);
      recordHit(acmeBits, 0);
      await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buildId: buildA.manifest.buildId,
          bitset: encodeBitset(acmeBits),
          tenant: 'acme',
        }),
      });

      // Day 10: deploy Build B with shifted lines (same branchHash) + a new branch.
      currentTime = BASE_TIME_MS + 10 * DAY_MS;
      const buildB = instrumentFixture(
        '// shifted down\n// by two lines\nfunction check(x) {\n  if (x > 0) {\n    return 1;\n  }\n  if (x < -10) {\n    return -1;\n  }\n  return 0;\n}',
        'src/check.ts',
      );
      collector.ingestManifest(buildB.manifest);

      // Day 15: tenant globex hits probe 0 on Build B.
      currentTime = BASE_TIME_MS + 15 * DAY_MS;
      const globexBits = createBitset(buildB.manifest.probes.length);
      recordHit(globexBits, 0);
      await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buildId: buildB.manifest.buildId,
          bitset: encodeBitset(globexBits),
          tenant: 'globex',
        }),
      });

      // Day 20: query 7d window -> acme's Day 2 hit is outside 7d, globex's Day 15 hit is inside 7d.
      currentTime = BASE_TIME_MS + 20 * DAY_MS;
      const report7dRes = await fetch(`${collector.url}/api/report?window=7d`);
      expect(report7dRes.status).toBe(200);
      const report7d = (await report7dRes.json()) as CollectorReport;
      expect(report7d.buildId).toBe(buildB.manifest.buildId);
      expect(report7d.coverage).toEqual({
        windowDays: 7,
        observedDays: 20,
        isComplete: true,
      });
      expect(report7d.tenants).toEqual(['acme', 'globex']);

      // Query 30d window -> observed 20 of 30 days (incomplete).
      const report30dRes = await fetch(
        `${collector.url}/api/report?window=30d`,
      );
      const report30d = (await report30dRes.json()) as CollectorReport;
      expect(report30d.coverage).toEqual({
        windowDays: 30,
        observedDays: 20,
        isComplete: false,
      });

      // Filter by tenant=acme in 7d -> probe 0 is cold because acme's last hit was Day 2.
      const acme7dRes = await fetch(
        `${collector.url}/api/report?window=7d&tenant=acme`,
      );
      const acme7d = (await acme7dRes.json()) as CollectorReport;
      expect(acme7d.files[0]).toEqual({
        filePath: 'src/check.ts',
        totalBranches: 4,
        coldBranches: 4,
        matureColdBranches: 4,
        warmBranches: 0,
      });

      // Explicit buildId selects Build A instead of latest Build B.
      const buildARes = await fetch(
        `${collector.url}/api/report?buildId=${buildA.manifest.buildId}`,
      );
      const buildAReport = (await buildARes.json()) as CollectorReport;
      expect(buildAReport.buildId).toBe(buildA.manifest.buildId);
      expect(buildAReport.files[0]?.totalBranches).toBe(2);

      // Invalid window returns 400.
      const badWindowRes = await fetch(
        `${collector.url}/api/report?window=14d`,
      );
      expect(badWindowRes.status).toBe(400);
    });
  });

  describe('when serving GET /api/files with double-defense security', () => {
    test('should serve listed source with evaluated branches, degrade cleanly when missing, and block unlisted, traversal, and symlink escapes', async () => {
      const rootDir = await createTempDir();
      const outsideDir = await createTempDir();
      await mkdir(join(rootDir, 'src'), { recursive: true });

      const sourceText = 'if (ready) {\n  start();\n}\n';
      const dotPrefixedSource = 'if (dot) {\n  ok();\n}\n';
      await writeFile(join(rootDir, 'src', 'app.ts'), sourceText, 'utf8');
      await writeFile(
        join(rootDir, '..double-dot.ts'),
        dotPrefixedSource,
        'utf8',
      );
      await writeFile(join(rootDir, '.env'), 'SECRET=topsecret\n', 'utf8');
      await writeFile(
        join(outsideDir, 'secret.txt'),
        'OUTSIDE_SECRET\n',
        'utf8',
      );
      await symlink(
        join(outsideDir, 'secret.txt'),
        join(rootDir, 'src', 'escape-link.ts'),
      );

      let currentTime = BASE_TIME_MS;
      const collector = await startCollector({
        rootDir,
        now: () => currentTime,
      });

      const appRes = instrument(sourceText, 'src/app.ts', {
        runtimeImport: false,
      });
      const missingRes = instrument('if (x) { y(); }', 'src/missing.ts', {
        runtimeImport: false,
        startProbeId: appRes.ok ? appRes.value.probes.length : 0,
      });
      const linkRes = instrument('if (z) { w(); }', 'src/escape-link.ts', {
        runtimeImport: false,
        startProbeId:
          (appRes.ok ? appRes.value.probes.length : 0) +
          (missingRes.ok ? missingRes.value.probes.length : 0),
      });
      const traversalRes = instrument('if (t) { u(); }', '../secret.txt', {
        runtimeImport: false,
        startProbeId:
          (appRes.ok ? appRes.value.probes.length : 0) +
          (missingRes.ok ? missingRes.value.probes.length : 0) +
          (linkRes.ok ? linkRes.value.probes.length : 0),
      });
      const dotPrefixedRes = instrument(dotPrefixedSource, '..double-dot.ts', {
        runtimeImport: false,
        startProbeId:
          (appRes.ok ? appRes.value.probes.length : 0) +
          (missingRes.ok ? missingRes.value.probes.length : 0) +
          (linkRes.ok ? linkRes.value.probes.length : 0) +
          (traversalRes.ok ? traversalRes.value.probes.length : 0),
      });
      if (
        !appRes.ok ||
        !missingRes.ok ||
        !linkRes.ok ||
        !traversalRes.ok ||
        !dotPrefixedRes.ok
      ) {
        throw new Error('Expected fixtures to instrument');
      }

      const manifest = buildManifest([
        ...appRes.value.probes,
        ...missingRes.value.probes,
        ...linkRes.value.probes,
        ...traversalRes.value.probes,
        ...dotPrefixedRes.value.probes,
      ]);
      collector.ingestManifest(manifest);

      // Day 2: acme hits probe 0; Day 15: globex hits probe 0.
      currentTime = BASE_TIME_MS + 2 * DAY_MS;
      const hit0 = createBitset(manifest.probes.length);
      recordHit(hit0, 0);
      await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buildId: manifest.buildId,
          bitset: encodeBitset(hit0),
          tenant: 'acme',
        }),
      });
      currentTime = BASE_TIME_MS + 15 * DAY_MS;
      await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buildId: manifest.buildId,
          bitset: encodeBitset(hit0),
          tenant: 'globex',
        }),
      });

      // Day 20: query src/app.ts with window=7d -> only globex is within 7d.
      currentTime = BASE_TIME_MS + 20 * DAY_MS;
      const fileRes = await fetch(
        `${collector.url}/api/files?path=src/app.ts&window=7d`,
      );
      expect(fileRes.status).toBe(200);
      const fileReport = (await fileRes.json()) as FileReport;
      expect(fileReport.source).toBe(sourceText);
      expect(fileReport.branches).toHaveLength(2);
      expect(fileReport.branches[0]?.status).toBe('warm');
      expect(fileReport.branches[0]?.tenants).toEqual(['globex']);
      expect(fileReport.branches[1]?.status).toBe('cold');
      expect(fileReport.branches[1]?.maturity).toBe('mature');
      expect(fileReport.branches[1]?.firstObservedAt).toBe(BASE_TIME_MS);
      expect(fileReport.branches[1]?.tenants).toEqual([]);

      // Listed in manifest but absent on disk -> 200 with source: null.
      const missingFileRes = await fetch(
        `${collector.url}/api/files?path=src/missing.ts`,
      );
      expect(missingFileRes.status).toBe(200);
      const missingFileReport = (await missingFileRes.json()) as FileReport;
      expect(missingFileReport.source).toBeNull();
      expect(missingFileReport.branches).toHaveLength(2);

      // Existing file on disk NOT in manifest -> 404.
      const envRes = await fetch(`${collector.url}/api/files?path=.env`);
      expect(envRes.status).toBe(404);

      // Symlink listed in manifest pointing outside rootDir -> 403.
      const symlinkRes = await fetch(
        `${collector.url}/api/files?path=src/escape-link.ts`,
      );
      expect(symlinkRes.status).toBe(403);

      // File inside rootDir whose name starts with ".." is allowed (not traversal).
      const dotPrefixedFileRes = await fetch(
        `${collector.url}/api/files?path=..double-dot.ts`,
      );
      expect(dotPrefixedFileRes.status).toBe(200);
      expect(((await dotPrefixedFileRes.json()) as FileReport).source).toBe(
        dotPrefixedSource,
      );

      // Traversal path listed in manifest escaping rootDir -> 403.
      const traversalFileRes = await fetch(
        `${collector.url}/api/files?path=../secret.txt`,
      );
      expect(traversalFileRes.status).toBe(403);
    });
  });

  describe('when apiKey and CORS are configured', () => {
    test('should protect manifests, report, and files with Bearer auth while keeping flushes open by default', async () => {
      const collector = await startCollector({
        apiKey: 'super-secret-collector-key',
        corsOrigin: 'https://app.example.com',
      });

      const { manifest } = instrumentFixture('if (ok) { go(); }', 'src/ok.ts');

      // Health stays open.
      expect((await fetch(`${collector.url}/api/health`)).status).toBe(200);

      // Unauthenticated manifest/report/files return 401.
      expect(
        (
          await fetch(`${collector.url}/api/manifests`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(manifest),
          })
        ).status,
      ).toBe(401);
      expect((await fetch(`${collector.url}/api/report`)).status).toBe(401);
      expect(
        (await fetch(`${collector.url}/api/files?path=src/ok.ts`)).status,
      ).toBe(401);

      // Wrong key returns 401.
      expect(
        (
          await fetch(`${collector.url}/api/report`, {
            headers: { authorization: 'Bearer wrong-key' },
          })
        ).status,
      ).toBe(401);

      // Valid key succeeds.
      const authHeaders = {
        authorization: 'Bearer super-secret-collector-key',
        'content-type': 'application/json',
      };
      expect(
        (
          await fetch(`${collector.url}/api/manifests`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify(manifest),
          })
        ).status,
      ).toBe(200);

      // POST /api/flushes remains open by default for navigator.sendBeacon.
      const flushRes = await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          buildId: manifest.buildId,
          bitset: encodeBitset(createBitset(manifest.probes.length)),
        }),
      });
      expect(flushRes.status).toBe(200);
      expect(flushRes.headers.get('access-control-allow-origin')).toBe(
        'https://app.example.com',
      );

      // Disallowed origin gets no CORS header.
      const otherOriginRes = await fetch(`${collector.url}/api/health`, {
        headers: { origin: 'https://evil.example.com' },
      });
      expect(
        otherOriginRes.headers.get('access-control-allow-origin'),
      ).toBeNull();

      // OPTIONS preflight returns 204 with CORS headers.
      const preflightRes = await fetch(`${collector.url}/api/flushes`, {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example.com' },
      });
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get('access-control-allow-origin')).toBe(
        'https://app.example.com',
      );
    });

    test('should require Bearer auth on POST /api/flushes when requireFlushAuth is true', async () => {
      const collector = await startCollector({
        apiKey: 'ci-playwright-key',
        requireFlushAuth: true,
      });
      const { manifest } = instrumentFixture('if (ci) { ok(); }', 'src/ci.ts');
      collector.ingestManifest(manifest);

      const unauthRes = await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buildId: manifest.buildId,
          bitset: encodeBitset(createBitset(manifest.probes.length)),
        }),
      });
      expect(unauthRes.status).toBe(401);

      const authRes = await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ci-playwright-key',
        },
        body: JSON.stringify({
          buildId: manifest.buildId,
          bitset: encodeBitset(createBitset(manifest.probes.length)),
        }),
      });
      expect(authRes.status).toBe(200);
    });

    test('should include CORS headers on 500 internal server error responses', async () => {
      const nowMock = vi.fn(() => BASE_TIME_MS);
      const collector = await startCollector({
        corsOrigin: 'https://app.example.com',
        now: nowMock,
      });
      const { manifest } = instrumentFixture(
        'if (fail) { boom(); }',
        'src/fail.ts',
      );
      collector.ingestManifest(manifest);

      nowMock.mockImplementation(() => {
        throw new Error('simulated clock failure');
      });
      const res = await fetch(`${collector.url}/api/flushes`, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          buildId: manifest.buildId,
          bitset: encodeBitset(createBitset(manifest.probes.length)),
        }),
      });

      expect(res.status).toBe(500);
      expect(res.headers.get('access-control-allow-origin')).toBe(
        'https://app.example.com',
      );
      expect(res.headers.get('vary')).toBe('Origin');
      expect(await res.json()).toEqual({
        ok: false,
        error: 'Internal server error',
      });
    });
  });

  describe('when ranking files by actionable Cold Branches', () => {
    test('should sort report files by matureColdBranches descending, then coldBranches descending, then filePath ascending', async () => {
      let currentTime = BASE_TIME_MS;
      const collector = await startCollector({ now: () => currentTime });

      const matureB = instrument('if (b) { runB(); }', 'src/z-mature.ts', {
        runtimeImport: false,
      });
      const matureA = instrument('if (a) { runA(); }', 'src/a-mature.ts', {
        runtimeImport: false,
        startProbeId: matureB.ok ? matureB.value.probes.length : 0,
      });
      if (!matureB.ok || !matureA.ok) {
        throw new Error('Expected mature fixtures to instrument');
      }

      // Day 0: ingest build-1 with two files so their probes become mature after 7d.
      collector.ingestManifest(
        buildManifest([...matureB.value.probes, ...matureA.value.probes], {
          buildId: 'build-1',
        }),
      );

      // Day 10: ingest build-2 adding a brand-new file with more (but immature) cold branches.
      currentTime = BASE_TIME_MS + 10 * DAY_MS;
      const immatureMany = instrument(
        'if (x) { one(); } if (y) { two(); } if (z) { three(); }',
        'src/b-immature-many.ts',
        {
          runtimeImport: false,
          startProbeId:
            matureB.value.probes.length + matureA.value.probes.length,
        },
      );
      if (!immatureMany.ok) {
        throw new Error('Expected immature fixture to instrument');
      }

      collector.ingestManifest(
        buildManifest(
          [
            ...matureB.value.probes,
            ...matureA.value.probes,
            ...immatureMany.value.probes,
          ],
          { buildId: 'build-2' },
        ),
      );

      const reportRes = await fetch(`${collector.url}/api/report`);
      expect(reportRes.status).toBe(200);
      const report = (await reportRes.json()) as CollectorReport;

      expect(report.files.map((file) => file.filePath)).toEqual([
        'src/a-mature.ts',
        'src/z-mature.ts',
        'src/b-immature-many.ts',
      ]);
    });
  });

  describe('when serving the zero-dependency Web Viewer static assets', () => {
    test('should serve GET /, /viewer.css, and /viewer.js with strict CSP and leak zero private data when apiKey is enabled', async () => {
      const collector = await startCollector({
        apiKey: 'viewer-secret-key',
      });
      const { manifest } = instrumentFixture(
        'if (secretFlag) { chargeCard(); }',
        'src/secret-billing.ts',
        'build-confidential-99',
      );
      collector.ingestManifest(manifest);

      const htmlRes = await fetch(`${collector.url}/`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-type')).toBe(
        'text/html; charset=utf-8',
      );
      const csp = htmlRes.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).not.toContain('unsafe-inline');
      const html = await htmlRes.text();
      expect(html).toContain('href="/viewer.css"');
      expect(html).toContain('src="/viewer.js"');
      expect(html).not.toContain('src/secret-billing.ts');
      expect(html).not.toContain('build-confidential-99');
      expect(html).not.toContain('viewer-secret-key');

      const cssRes = await fetch(`${collector.url}/viewer.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-type')).toBe(
        'text/css; charset=utf-8',
      );
      const css = await cssRes.text();
      expect(css).toContain('forced-colors: active');
      expect(css).toContain('user-select: none');

      const jsRes = await fetch(`${collector.url}/viewer.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toBe(
        'text/javascript; charset=utf-8',
      );
      const js = await jsRes.text();
      expect(js).toContain('/api/report');
      expect(js).toContain('showModal');
      expect(js).not.toContain('node:crypto');
    });
  });
});
