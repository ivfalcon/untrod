import { afterEach, describe, expect, test, vi } from 'vitest';

import { createHttpTransport, type FlushPayload } from './index.ts';

const ENDPOINT_FIXTURE = 'https://collector.example/api/flushes';
const PAYLOAD_FIXTURE: FlushPayload = {
  buildId: 'a1b2c3d4e5f60718',
  bitset: 'AQI',
  tenant: 'acme-corp',
};

function stubFetch(status = 200) {
  const fetchMock = vi.fn<
    (url: string, init: RequestInit) => Promise<Response>
  >(() => Promise.resolve(new Response(null, { status })));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('createHttpTransport', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('when endpoint is invalid', () => {
    test('should throw RangeError for an empty or whitespace-only endpoint', () => {
      expect(() => createHttpTransport('')).toThrow(RangeError);
      expect(() => createHttpTransport('   ')).toThrow(RangeError);
    });
  });

  describe('when fetch is available without custom headers', () => {
    test('should POST text/plain via fetch with keepalive and no credentials even when sendBeacon exists', async () => {
      const sendBeaconMock = vi.fn(() => true);
      const fetchMock = stubFetch();
      vi.stubGlobal('navigator', { sendBeacon: sendBeaconMock });

      const transport = createHttpTransport(ENDPOINT_FIXTURE);
      await transport(PAYLOAD_FIXTURE);

      expect(sendBeaconMock).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(ENDPOINT_FIXTURE, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify(PAYLOAD_FIXTURE),
        keepalive: true,
      });
    });

    test('should set keepalive to false when serialized body exceeds 45,000 characters', async () => {
      const fetchMock = stubFetch();

      const largePayloadFixture: FlushPayload = {
        buildId: 'a1b2c3d4e5f60718',
        bitset: 'A'.repeat(45_000),
      };

      const transport = createHttpTransport(ENDPOINT_FIXTURE);
      await transport(largePayloadFixture);

      expect(fetchMock).toHaveBeenCalledWith(
        ENDPOINT_FIXTURE,
        expect.objectContaining({ keepalive: false }),
      );
    });
  });

  describe('when custom headers are configured', () => {
    test('should deduplicate Content-Type case-insensitively and preserve custom headers', async () => {
      const fetchMock = stubFetch(202);

      const transport = createHttpTransport(ENDPOINT_FIXTURE, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Authorization: 'Bearer secret_token',
        },
      });
      await transport(PAYLOAD_FIXTURE);

      expect(fetchMock).toHaveBeenCalledWith(
        ENDPOINT_FIXTURE,
        expect.objectContaining({
          headers: {
            'content-type': 'application/json; charset=utf-8',
            authorization: 'Bearer secret_token',
          },
        }),
      );
    });

    test('should default Content-Type to text/plain when custom headers omit it', async () => {
      const fetchMock = stubFetch();

      const transport = createHttpTransport(ENDPOINT_FIXTURE, {
        headers: { Authorization: 'Bearer secret_token' },
      });
      await transport(PAYLOAD_FIXTURE);

      expect(fetchMock).toHaveBeenCalledWith(
        ENDPOINT_FIXTURE,
        expect.objectContaining({
          headers: {
            authorization: 'Bearer secret_token',
            'content-type': 'text/plain',
          },
        }),
      );
    });
  });

  describe('when classifying HTTP response statuses', () => {
    test.each([408, 429, 500, 502, 503])(
      'should reject on transient HTTP status %i so runtime can roll back',
      async (status) => {
        stubFetch(status);

        const transport = createHttpTransport(ENDPOINT_FIXTURE);

        await expect(transport(PAYLOAD_FIXTURE)).rejects.toThrow(
          String(status),
        );
      },
    );

    test('should reject on network errors', async () => {
      const fetchMock = vi.fn(() =>
        Promise.reject(new TypeError('Failed to fetch')),
      );
      vi.stubGlobal('fetch', fetchMock);

      const transport = createHttpTransport(ENDPOINT_FIXTURE);

      await expect(transport(PAYLOAD_FIXTURE)).rejects.toThrow(
        'Failed to fetch',
      );
    });

    test.each([400, 401, 403, 404, 413, 422, 418])(
      'should resolve without throwing on permanent HTTP status %i',
      async (status) => {
        stubFetch(status);

        const transport = createHttpTransport(ENDPOINT_FIXTURE);

        await expect(transport(PAYLOAD_FIXTURE)).resolves.toBeUndefined();
      },
    );
  });

  describe('when fetch is unavailable', () => {
    test('should fall back to sendBeacon with a plain text string when no custom headers are set', async () => {
      const sendBeaconMock = vi.fn<(url: string, data: string) => boolean>(
        () => true,
      );
      vi.stubGlobal('fetch', undefined);
      vi.stubGlobal('navigator', { sendBeacon: sendBeaconMock });

      const transport = createHttpTransport(ENDPOINT_FIXTURE);
      await transport(PAYLOAD_FIXTURE);

      expect(sendBeaconMock).toHaveBeenCalledTimes(1);
      expect(sendBeaconMock).toHaveBeenCalledWith(
        ENDPOINT_FIXTURE,
        JSON.stringify(PAYLOAD_FIXTURE),
      );
    });

    test('should reject when sendBeacon returns false or throws', async () => {
      vi.stubGlobal('fetch', undefined);
      vi.stubGlobal('navigator', { sendBeacon: vi.fn(() => false) });

      const transport = createHttpTransport(ENDPOINT_FIXTURE);
      await expect(transport(PAYLOAD_FIXTURE)).rejects.toThrow();

      vi.stubGlobal('navigator', {
        sendBeacon: vi.fn(() => {
          throw new TypeError('blocked');
        }),
      });
      await expect(transport(PAYLOAD_FIXTURE)).rejects.toThrow();
    });

    test('should reject when neither fetch nor sendBeacon exists', async () => {
      vi.stubGlobal('fetch', undefined);
      vi.stubGlobal('navigator', undefined);

      const transport = createHttpTransport(ENDPOINT_FIXTURE);

      await expect(transport(PAYLOAD_FIXTURE)).rejects.toThrow();
    });

    test('should reject without calling sendBeacon when custom headers are configured', async () => {
      const sendBeaconMock = vi.fn(() => true);
      vi.stubGlobal('fetch', undefined);
      vi.stubGlobal('navigator', { sendBeacon: sendBeaconMock });

      const transport = createHttpTransport(ENDPOINT_FIXTURE, {
        headers: { Authorization: 'Bearer secret_token' },
      });

      await expect(transport(PAYLOAD_FIXTURE)).rejects.toThrow();
      expect(sendBeaconMock).not.toHaveBeenCalled();
    });
  });
});
