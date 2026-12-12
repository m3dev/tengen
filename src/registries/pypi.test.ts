import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { PypiRegistryProxy, versionKey } from './pypi.ts';
import { makeHandle, makeReq, makeRes, responseBody } from './test-helpers.ts';
import { __resetCachesForTesting } from './base.ts';

vi.mock('axios', () => ({
  default: { get: vi.fn() },
}));
vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
}));

import axios from 'axios';
const mockReadFileSync = vi.mocked(readFileSync);

const DELAY_MS = 7 * 24 * 60 * 60 * 1000;
const CUTOFF = new Date('2024-01-15T00:00:00Z');
const NOW = new Date(CUTOFF.getTime() + DELAY_MS);

const proxy = new PypiRegistryProxy({
  upstream: 'https://pypi.org',
  delayMs: DELAY_MS,
  maliciousDbPath: '/dev/null',
});

const handle = makeHandle(proxy, vi.mocked(axios.get));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

function makeSimpleFile(
  filename: string,
  uploadTime: string,
): Record<string, unknown> {
  return {
    filename,
    url: `https://files.pythonhosted.org/packages/${filename}`,
    hashes: { sha256: 'abc123' },
    'upload-time': uploadTime,
  };
}

function makeMetadataFile(uploadTime: string): Record<string, unknown> {
  return { upload_time_iso_8601: uploadTime, filename: 'pkg.tar.gz' };
}

describe('PypiRegistryProxy – routing', () => {
  it('routes /simple/{name}/ to simple API handler (not streamed)', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: [],
      files: [],
    };
    const res = await handle('/simple/requests/', data);
    expect(res.send).toHaveBeenCalled();
  });

  it('routes /pypi/{name}/json to JSON API handler (not redirected)', async () => {
    const data = {
      info: { name: 'requests', version: '2.28.0' },
      last_serial: 1,
      releases: {},
      urls: [],
    };
    const res = await handle('/pypi/requests/json', data);
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('routes /packages/ paths to download handler', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(makeReq('/packages/requests-2.28.0.tar.gz'), res);
    expect(res.send).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(307, 'https://pypi.org/packages/requests-2.28.0.tar.gz');
  });
});

describe('PypiRegistryProxy – simple API (/simple/{name}/)', () => {
  it('returns HTML by default', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: [],
      files: [],
    };
    const res = await handle('/simple/requests/', data);
    expect(res.setHeader).toHaveBeenCalledWith('content-type', 'text/html');
    expect(res.send).toHaveBeenCalled();
  });

  it('returns JSON when Accept header is application/vnd.pypi.simple.v1+json', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: [],
      files: [],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/simple/requests/', {
        accept: 'application/vnd.pypi.simple.v1+json',
      }),
      res,
    );
    expect(res.setHeader).toHaveBeenCalledWith(
      'content-type',
      'application/vnd.pypi.simple.v1+json',
    );
    expect(res.json).toHaveBeenCalled();
  });

  it('filters out files published after cutoff', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0', '2.29.0'],
      files: [
        makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z'), // before → allowed
        makeSimpleFile('requests-2.29.0.tar.gz', '2024-02-01T00:00:00Z'), // after  → filtered
      ],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/simple/requests/', {
        accept: 'application/vnd.pypi.simple.v1+json',
      }),
      res,
    );
    const result = responseBody(res);
    expect((result['files'] as unknown[]).length).toBe(1);
    expect((result['files'] as Record<string, unknown>[])[0]['filename']).toBe(
      'requests-2.28.0.tar.gz',
    );
  });

  it('includes files published exactly at cutoff', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-15T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/simple/requests/', {
        accept: 'application/vnd.pypi.simple.v1+json',
      }),
      res,
    );
    const result = responseBody(res);
    expect((result['files'] as unknown[]).length).toBe(1);
    expect((result['files'] as Record<string, unknown>[])[0]['filename']).toBe(
      'requests-2.28.0.tar.gz',
    );
  });

  it('excludes files without upload-time', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['old'],
      files: [{ filename: 'requests-old.tar.gz', url: '...', hashes: {} }],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/simple/requests/', {
        accept: 'application/vnd.pypi.simple.v1+json',
      }),
      res,
    );
    const result = responseBody(res);
    expect((result['files'] as unknown[]).length).toBe(0);
  });

  it('proxies upstream non-200 status', async () => {
    const res = await handle('/simple/requests/', { error: 'not found' }, 404);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  // A proxied-mode proxy without --base-url falls back to proxy-root-relative paths.
  const pipeProxyNoBase = new PypiRegistryProxy({
    upstream: 'https://pypi.org',
    delayMs: DELAY_MS,
    maliciousDbPath: '/dev/null',
    upstreamAccess: 'proxied',
  });

  it('leaves file URLs untouched in direct mode', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    // The default `proxy` uses direct mode.
    await proxy.handleRequest(
      makeReq('/simple/requests/', {
        accept: 'application/vnd.pypi.simple.v1+json',
      }),
      res,
    );
    const result = responseBody(res);
    const files = result['files'] as Record<string, unknown>[];
    expect(files[0]['url']).toBe(
      'https://files.pythonhosted.org/packages/requests-2.28.0.tar.gz',
    );
  });

  it('rewrites file URLs to proxy-relative paths in proxied mode (no base URL)', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await pipeProxyNoBase.handleRequest(
      makeReq('/simple/requests/', { accept: 'application/vnd.pypi.simple.v1+json' }),
      res,
    );
    const result = responseBody(res);
    const files = result['files'] as Record<string, unknown>[];
    expect(files[0]['url']).toBe('/pypi/packages/requests-2.28.0.tar.gz');
  });

  it('rewrites file URLs to absolute base-url paths in proxied mode', async () => {
    const pipeProxy = new PypiRegistryProxy({
      upstream: 'https://pypi.org',
      delayMs: DELAY_MS,
      maliciousDbPath: '/dev/null',
      upstreamAccess: 'proxied',
      baseUrl: 'https://tengen.example.com',
    });
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await pipeProxy.handleRequest(
      makeReq('/simple/requests/', {
        accept: 'application/vnd.pypi.simple.v1+json',
      }),
      res,
    );
    const result = responseBody(res);
    const files = result['files'] as Record<string, unknown>[];
    expect(files[0]['url']).toBe(
      'https://tengen.example.com/pypi/packages/requests-2.28.0.tar.gz',
    );
  });

  it('rewrites file URLs to proxy-relative paths in HTML response (proxied mode)', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await pipeProxyNoBase.handleRequest(makeReq('/simple/requests/'), res);
    const html = vi.mocked(res.send).mock.calls[0][0] as string;
    expect(html).toContain('href="/pypi/packages/requests-2.28.0.tar.gz"');
    expect(html).not.toContain('files.pythonhosted.org');
  });

  it('leaves file URLs untouched in HTML response in direct mode', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(makeReq('/simple/requests/'), res);
    const html = vi.mocked(res.send).mock.calls[0][0] as string;
    expect(html).toContain(
      'href="https://files.pythonhosted.org/packages/requests-2.28.0.tar.gz"',
    );
  });
});

describe('PypiRegistryProxy – simple API with unnormalized filename versions', () => {
  // PyPI lists `13.0.3` in `versions`, but the wheel keeps `13.0.3.0` in its
  // filename (e.g. cuda-toolkit). Both must be kept, not dropped.
  it('keeps a file whose filename version is an unnormalized spelling of a listed version', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'cuda-toolkit',
      versions: ['13.0.2', '13.0.3'],
      files: [
        makeSimpleFile('cuda_toolkit-13.0.2-py2.py3-none-any.whl', '2024-01-01T00:00:00Z'),
        makeSimpleFile('cuda_toolkit-13.0.3.0-py2.py3-none-any.whl', '2024-01-02T00:00:00Z'),
      ],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/simple/cuda-toolkit/', {
        accept: 'application/vnd.pypi.simple.v1+json',
      }),
      res,
    );
    const result = responseBody(res);
    expect(
      (result['files'] as Record<string, unknown>[]).map((f) => f['filename']),
    ).toEqual([
      'cuda_toolkit-13.0.2-py2.py3-none-any.whl',
      'cuda_toolkit-13.0.3.0-py2.py3-none-any.whl',
    ]);
    expect(result['versions']).toEqual(['13.0.2', '13.0.3']);
  });

  it('still applies the delay to a file with an unnormalized filename version', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'cuda-toolkit',
      versions: ['13.0.3'],
      files: [
        makeSimpleFile('cuda_toolkit-13.0.3.0-py2.py3-none-any.whl', '2024-02-01T00:00:00Z'),
      ],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/simple/cuda-toolkit/', {
        accept: 'application/vnd.pypi.simple.v1+json',
      }),
      res,
    );
    const result = responseBody(res);
    expect(result['files']).toEqual([]);
    expect(result['versions']).toEqual([]);
  });

  it('does not associate 1.0.1 files with version 1.0', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'pkg',
      versions: ['1.0'],
      files: [makeSimpleFile('pkg-1.0.1-py3-none-any.whl', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/simple/pkg/', { accept: 'application/vnd.pypi.simple.v1+json' }),
      res,
    );
    expect(responseBody(res)['files']).toEqual([]);
  });

  it('redirects the download of a file with an unnormalized filename version', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'cuda-toolkit',
      versions: ['13.0.3'],
      files: [
        makeSimpleFile('cuda_toolkit-13.0.3.0-py2.py3-none-any.whl', '2024-01-01T00:00:00Z'),
      ],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/packages/cuda_toolkit-13.0.3.0-py2.py3-none-any.whl'),
      res,
    );
    expect(res.redirect).toHaveBeenCalledWith(
      307,
      'https://pypi.org/packages/cuda_toolkit-13.0.3.0-py2.py3-none-any.whl',
    );
  });
});

describe('versionKey', () => {
  it.each([
    ['13.0.3.0', '13.0.3'],
    ['13.0.3', '13.0.3'],
    ['1.0', '1'],
    ['1.0.0', '1'],
    ['0', '0'],
    ['01.02', '1.2'],
    ['V1.0', '1'],
    ['0!1.0', '1'],
    ['1!1.0', '1!1'],
    ['1.0.0rc1', '1rc1'],
    ['2.0.0.post1', '2.post1'],
    ['1.0.1', '1.0.1'],
    ['20240101000000000001', '20240101000000000001'],
  ])('%s → %s', (input, expected) => {
    expect(versionKey(input)).toBe(expected);
  });

  it('keeps 1.0.1 and 1.0 distinct', () => {
    expect(versionKey('1.0.1')).not.toBe(versionKey('1.0'));
  });
});

describe('PypiRegistryProxy – JSON API package-level (/pypi/{name}/json)', () => {
  it('filters out versions published after cutoff', async () => {
    const data = {
      info: { name: 'requests', version: '2.29.0' },
      last_serial: 1,
      releases: {
        '2.28.0': [makeMetadataFile('2024-01-01T00:00:00Z')], // before → allowed
        '2.29.0': [makeMetadataFile('2024-02-01T00:00:00Z')], // after  → filtered
      },
      urls: [makeMetadataFile('2024-02-01T00:00:00Z')],
    };
    const res = await handle('/pypi/requests/json', data);
    const result = responseBody(res);
    expect(Object.keys(result['releases'] as Record<string, unknown>)).toEqual([
      '2.28.0',
    ]);
  });

  it('includes versions published exactly at cutoff', async () => {
    const data = {
      info: { name: 'requests', version: '2.28.0' },
      last_serial: 1,
      releases: { '2.28.0': [makeMetadataFile('2024-01-15T00:00:00Z')] },
      urls: [],
    };
    const res = await handle('/pypi/requests/json', data);
    expect(res.status).toHaveBeenCalledWith(200);
    const result = responseBody(res);
    expect(Object.keys(result['releases'] as Record<string, unknown>)).toEqual([
      '2.28.0',
    ]);
  });

  it('updates info.version to the latest allowed version', async () => {
    const data = {
      info: { name: 'requests', version: '2.29.0' },
      last_serial: 1,
      releases: {
        '2.27.0': [makeMetadataFile('2024-01-01T00:00:00Z')],
        '2.28.0': [makeMetadataFile('2024-01-10T00:00:00Z')], // newest allowed
        '2.29.0': [makeMetadataFile('2024-02-01T00:00:00Z')], // filtered
      },
      urls: [makeMetadataFile('2024-02-01T00:00:00Z')],
    };
    const res = await handle('/pypi/requests/json', data);
    const result = responseBody(res);
    expect((result['info'] as Record<string, unknown>)['version']).toBe(
      '2.28.0',
    );
  });

  it('updates urls to files of the latest allowed version', async () => {
    const file2270 = makeMetadataFile('2024-01-01T00:00:00Z');
    const file2280 = makeMetadataFile('2024-01-10T00:00:00Z');
    const data = {
      info: { name: 'requests', version: '2.29.0' },
      last_serial: 1,
      releases: {
        '2.27.0': [file2270],
        '2.28.0': [file2280],
        '2.29.0': [makeMetadataFile('2024-02-01T00:00:00Z')],
      },
      urls: [makeMetadataFile('2024-02-01T00:00:00Z')],
    };
    const res = await handle('/pypi/requests/json', data);
    const result = responseBody(res);
    expect(result['urls']).toEqual([file2280]);
  });

  it('returns 200 with empty releases when all versions are after cutoff', async () => {
    const data = {
      info: { name: 'requests', version: '2.29.0' },
      last_serial: 1,
      releases: { '2.29.0': [makeMetadataFile('2024-02-01T00:00:00Z')] },
      urls: [],
    };
    const res = await handle('/pypi/requests/json', data);
    expect(res.status).toHaveBeenCalledWith(200);
    const result = responseBody(res);
    expect(Object.keys(result['releases'] as Record<string, unknown>)).toEqual(
      [],
    );
  });

  it('returns 200 with empty releases when all release file arrays are empty', async () => {
    const data = {
      info: { name: 'requests', version: '2.29.0' },
      last_serial: 1,
      releases: {
        '2.28.0': [], // empty → skipped
        '2.29.0': [makeMetadataFile('2024-02-01T00:00:00Z')], // filtered
      },
      urls: [],
    };
    const res = await handle('/pypi/requests/json', data);
    expect(res.status).toHaveBeenCalledWith(200);
    const result = responseBody(res);
    expect(Object.keys(result['releases'] as Record<string, unknown>)).toEqual(
      [],
    );
  });

  it('uses the earliest file upload time when a release has multiple files', async () => {
    const data = {
      info: { name: 'requests', version: '2.28.0' },
      last_serial: 1,
      releases: {
        '2.28.0': [
          makeMetadataFile('2024-01-10T00:00:00Z'), // earlier, before cutoff → allowed
          makeMetadataFile('2024-01-20T00:00:00Z'), // later, after cutoff
        ],
      },
      urls: [],
    };
    const res = await handle('/pypi/requests/json', data);
    expect(res.status).toHaveBeenCalledWith(200);
    const result = responseBody(res);
    expect(Object.keys(result['releases'] as Record<string, unknown>)).toEqual([
      '2.28.0',
    ]);
  });

  it('proxies upstream non-200 status', async () => {
    const res = await handle(
      '/pypi/requests/json',
      { error: 'not found' },
      404,
    );
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('PypiRegistryProxy – JSON API file URL rewriting', () => {
  function fileWithUrl(uploadTime: string, filename: string) {
    return {
      upload_time_iso_8601: uploadTime,
      filename,
      url: `https://files.pythonhosted.org/packages/ab/cd/${filename}`,
    };
  }

  function jsonData() {
    return {
      info: { name: 'requests', version: '2.28.0' },
      last_serial: 1,
      releases: {
        '2.28.0': [fileWithUrl('2024-01-01T00:00:00Z', 'requests-2.28.0.tar.gz')],
      },
      urls: [fileWithUrl('2024-01-01T00:00:00Z', 'requests-2.28.0.tar.gz')],
    };
  }

  async function fetchJson(p: PypiRegistryProxy) {
    vi.mocked(axios.get).mockResolvedValue({
      status: 200,
      data: jsonData(),
      headers: {},
    });
    const res = makeRes();
    await p.handleRequest(makeReq('/pypi/requests/json'), res);
    return responseBody(res);
  }

  it('rewrites JSON API file URLs to the base URL in proxied mode', async () => {
    const p = new PypiRegistryProxy({
      upstream: 'https://pypi.org',
      delayMs: DELAY_MS,
      maliciousDbPath: '/dev/null',
      upstreamAccess: 'proxied',
      baseUrl: 'https://tengen.example.com',
    });
    const result = await fetchJson(p);
    const urls = result['urls'] as Array<{ url: string }>;
    const releases = result['releases'] as Record<string, Array<{ url: string }>>;
    expect(urls[0].url).toBe(
      'https://tengen.example.com/pypi/packages/ab/cd/requests-2.28.0.tar.gz',
    );
    expect(releases['2.28.0'][0].url).toBe(
      'https://tengen.example.com/pypi/packages/ab/cd/requests-2.28.0.tar.gz',
    );
  });

  it('leaves JSON API file URLs untouched in direct mode', async () => {
    const p = new PypiRegistryProxy({
      upstream: 'https://pypi.org',
      delayMs: DELAY_MS,
      maliciousDbPath: '/dev/null',
      upstreamAccess: 'direct',
      baseUrl: 'https://tengen.example.com',
    });
    const result = await fetchJson(p);
    const urls = result['urls'] as Array<{ url: string }>;
    expect(urls[0].url).toBe(
      'https://files.pythonhosted.org/packages/ab/cd/requests-2.28.0.tar.gz',
    );
  });

  it('leaves JSON API file URLs untouched in proxied mode without a base URL', async () => {
    const p = new PypiRegistryProxy({
      upstream: 'https://pypi.org',
      delayMs: DELAY_MS,
      maliciousDbPath: '/dev/null',
      upstreamAccess: 'proxied',
    });
    const result = await fetchJson(p);
    const urls = result['urls'] as Array<{ url: string }>;
    expect(urls[0].url).toBe(
      'https://files.pythonhosted.org/packages/ab/cd/requests-2.28.0.tar.gz',
    );
  });
});

describe('PypiRegistryProxy – JSON API version-specific (/pypi/{name}/{version}/json)', () => {
  it('returns data when release files are before cutoff', async () => {
    const data = {
      info: { name: 'requests', version: '2.28.0' },
      last_serial: 1,
      releases: {
        '2.28.0': [makeMetadataFile('2024-01-01T00:00:00Z')], // before → allowed
      },
      urls: [makeMetadataFile('2024-01-01T00:00:00Z')],
    };
    const res = await handle('/pypi/requests/2.28.0/json', data);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(data);
  });

  it('uses the earliest file upload time when a release has multiple files', async () => {
    const data = {
      info: { name: 'requests', version: '2.28.0' },
      last_serial: 1,
      releases: {
        '2.28.0': [
          makeMetadataFile('2024-01-10T00:00:00Z'), // earliest, before cutoff → version allowed
          makeMetadataFile('2024-01-20T00:00:00Z'), // later
        ],
      },
      urls: [],
    };
    const res = await handle('/pypi/requests/2.28.0/json', data);
    // earliest is before cutoff → allowed
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('returns 200 with empty releases when the specific version is after cutoff', async () => {
    const data = {
      info: { name: 'requests', version: '2.29.0' },
      last_serial: 1,
      releases: { '2.29.0': [makeMetadataFile('2024-02-01T00:00:00Z')] }, // after cutoff → filtered
      urls: [makeMetadataFile('2024-02-01T00:00:00Z')],
    };
    const res = await handle('/pypi/requests/2.29.0/json', data);
    expect(res.status).toHaveBeenCalledWith(200);
    const result = responseBody(res);
    expect(Object.keys(result['releases'] as Record<string, unknown>)).toEqual([]);
  });

  it('proxies upstream non-200 status', async () => {
    const res = await handle(
      '/pypi/requests/2.29.0/json',
      { error: 'not found' },
      404,
    );
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('PypiRegistryProxy – download route (/packages/...)', () => {
  it('redirects .tar.gz artifact when version is within delay', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(makeReq('/packages/requests-2.28.0.tar.gz'), res);
    expect(res.redirect).toHaveBeenCalledWith(307, 'https://pypi.org/packages/requests-2.28.0.tar.gz');
  });

  it('redirects .whl artifact when version is within delay', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0-py3-none-any.whl', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(makeReq('/packages/requests-2.28.0-py3-none-any.whl'), res);
    expect(res.redirect).toHaveBeenCalledWith(307, 'https://pypi.org/packages/requests-2.28.0-py3-none-any.whl');
  });

  it('redirects artifact at nested /packages/{a}/{b}/{c}/{file} path', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(makeReq('/packages/ab/cd/ef123/requests-2.28.0.tar.gz'), res);
    expect(res.redirect).toHaveBeenCalledWith(307, 'https://pypi.org/packages/ab/cd/ef123/requests-2.28.0.tar.gz');
  });

  it('returns 404 when version is too new', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.29.0'],
      files: [makeSimpleFile('requests-2.29.0.tar.gz', '2024-02-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(makeReq('/packages/requests-2.29.0.tar.gz'), res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('returns 404 when file is not found in Simple API', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: [],
      files: [],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(makeReq('/packages/requests-2.28.0.tar.gz'), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('returns 404 when Simple API returns non-200', async () => {
    vi.mocked(axios.get).mockResolvedValue({ status: 404, data: {}, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(makeReq('/packages/requests-2.28.0.tar.gz'), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('redirects .whl.metadata artifact by looking up the corresponding .whl in Simple API', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'boto3',
      versions: ['1.35.90'],
      files: [makeSimpleFile('boto3-1.35.90-py3-none-any.whl', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/packages/5c/f9/abc/boto3-1.35.90-py3-none-any.whl.metadata'),
      res,
    );
    expect(res.redirect).toHaveBeenCalledWith(
      307,
      'https://pypi.org/packages/5c/f9/abc/boto3-1.35.90-py3-none-any.whl.metadata',
    );
  });

  it('returns 404 for .whl.metadata when version is too new', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'boto3',
      versions: ['1.35.90'],
      files: [makeSimpleFile('boto3-1.35.90-py3-none-any.whl', '2024-02-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/packages/5c/f9/abc/boto3-1.35.90-py3-none-any.whl.metadata'),
      res,
    );
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.redirect).not.toHaveBeenCalled();
  });
});

describe('PypiRegistryProxy – namespace packages with dots in name', () => {
  it('redirects .whl with dots in package name (e.g. ruamel.yaml.clib)', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'ruamel-yaml-clib',
      versions: ['0.2.14'],
      files: [makeSimpleFile('ruamel.yaml.clib-0.2.14-cp314-cp314-macosx_15_0_arm64.whl', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/packages/6b/fa/3234f913fe9a6525a7b97c6dad1f51e72b917e6872e051a5e2ffd8b16fbb/ruamel.yaml.clib-0.2.14-cp314-cp314-macosx_15_0_arm64.whl'),
      res,
    );
    expect(vi.mocked(axios.get)).toHaveBeenCalledWith(
      expect.stringContaining('/simple/ruamel-yaml-clib/'),
      expect.anything(),
    );
    expect(res.redirect).toHaveBeenCalledWith(
      307,
      expect.stringContaining('ruamel.yaml.clib-0.2.14-cp314-cp314-macosx_15_0_arm64.whl'),
    );
  });

  it('redirects .tar.gz with dots in package name', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'ruamel-yaml-clib',
      versions: ['0.2.14'],
      files: [makeSimpleFile('ruamel.yaml.clib-0.2.14.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/packages/ab/cd/ruamel.yaml.clib-0.2.14.tar.gz'),
      res,
    );
    expect(vi.mocked(axios.get)).toHaveBeenCalledWith(
      expect.stringContaining('/simple/ruamel-yaml-clib/'),
      expect.anything(),
    );
    expect(res.redirect).toHaveBeenCalledWith(
      307,
      expect.stringContaining('ruamel.yaml.clib-0.2.14.tar.gz'),
    );
  });

  it('filters versions for simple API with dotted package names', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'ruamel-yaml-clib',
      versions: ['0.2.14'],
      files: [makeSimpleFile('ruamel.yaml.clib-0.2.14-cp314-cp314-macosx_15_0_arm64.whl', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await proxy.handleRequest(
      makeReq('/simple/ruamel-yaml-clib/', { accept: 'application/vnd.pypi.simple.v1+json' }),
      res,
    );
    const result = responseBody(res);
    expect((result['files'] as unknown[]).length).toBe(1);
    expect((result['versions'] as unknown[]).length).toBe(1);
  });
});

describe('PypiRegistryProxy – malicious filtering', () => {
  const MALICIOUS_DB = JSON.stringify({
    pypi: { maliciousPackages: ['evil-pkg'], maliciousVersions: { 'requests': ['2.28.0'] } },
  });

  let maliciousProxy: PypiRegistryProxy;
  let maliciousHandle: ReturnType<typeof makeHandle>;

  beforeEach(() => {
    // The combined DB is cached per module; reset it so a test that installs
    // its own DB actually gets it.
    __resetCachesForTesting();
    mockReadFileSync.mockReturnValue(MALICIOUS_DB);
    maliciousProxy = new PypiRegistryProxy({
      upstream: 'https://pypi.org',
      delayMs: DELAY_MS,
      maliciousDbPath: '/dev/null',
    });
    maliciousHandle = makeHandle(maliciousProxy, vi.mocked(axios.get));
  });

  afterEach(() => {
    mockReadFileSync.mockReset();
  });

  it('blocks all files of a fully malicious package (simple API)', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'evil-pkg',
      versions: ['1.0.0'],
      files: [makeSimpleFile('evil-pkg-1.0.0.tar.gz', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await maliciousProxy.handleRequest(
      makeReq('/simple/evil-pkg/', { accept: 'application/vnd.pypi.simple.v1+json' }),
      res,
    );
    const result = responseBody(res);
    expect((result['files'] as unknown[]).length).toBe(0);
    expect((result['versions'] as unknown[]).length).toBe(0);
  });

  it('blocks specific malicious versions while keeping safe ones (simple API)', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0', '2.29.0'],
      files: [
        makeSimpleFile('requests-2.28.0.tar.gz', '2024-01-01T00:00:00Z'), // malicious → blocked
        makeSimpleFile('requests-2.29.0.tar.gz', '2024-01-10T00:00:00Z'), // safe → allowed
      ],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await maliciousProxy.handleRequest(
      makeReq('/simple/requests/', { accept: 'application/vnd.pypi.simple.v1+json' }),
      res,
    );
    const result = responseBody(res);
    const files = result['files'] as Record<string, unknown>[];
    expect(files.length).toBe(1);
    expect(files[0]['filename']).toBe('requests-2.29.0.tar.gz');
  });

  it('does not leak a malicious version whose number is a prefix of a safe one (simple API)', async () => {
    // Regression: substring matching on `-${ver}.` made `requests-2.28.1.*`
    // match `ver="2.28"` too, so a malicious 2.28.1 could slip through under
    // the 2.28 label even when 2.28.1 itself was in the malicious DB.
    // (`2.28` and `2.28.0` are the same version under PEP 440, so a malicious
    // `2.28.0` blocks both; see the test below.)
    const maliciousDb = JSON.stringify({
      pypi: {
        maliciousPackages: [],
        maliciousVersions: { requests: ['2.28.1'] },
      },
    });
    mockReadFileSync.mockReturnValue(maliciousDb);
    const prefixProxy = new PypiRegistryProxy({
      upstream: 'https://pypi.org',
      delayMs: DELAY_MS,
      maliciousDbPath: '/dev/null',
    });

    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28', '2.28.1'],
      files: [
        makeSimpleFile('requests-2.28.tar.gz', '2024-01-01T00:00:00Z'),
        makeSimpleFile('requests-2.28.1.tar.gz', '2024-01-01T00:00:00Z'),
      ],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await prefixProxy.handleRequest(
      makeReq('/simple/requests/', { accept: 'application/vnd.pypi.simple.v1+json' }),
      res,
    );
    const result = responseBody(res);
    const files = result['files'] as Record<string, unknown>[];
    expect(files.map((f) => f['filename'])).toEqual(['requests-2.28.tar.gz']);
  });

  it('blocks every PEP 440 spelling of a malicious version (simple API)', async () => {
    // The DB says `13.0.3.0`; PyPI lists `13.0.3` and one file keeps the
    // `13.0.3.0` spelling, another uses `13.0.3`. Both are the same version.
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        pypi: { maliciousPackages: [], maliciousVersions: { pkg: ['13.0.3.0'] } },
      }),
    );
    const spellingProxy = new PypiRegistryProxy({
      upstream: 'https://pypi.org',
      delayMs: DELAY_MS,
      maliciousDbPath: '/dev/null',
    });
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'pkg',
      versions: ['13.0.2', '13.0.3'],
      files: [
        makeSimpleFile('pkg-13.0.2-py3-none-any.whl', '2024-01-01T00:00:00Z'),
        makeSimpleFile('pkg-13.0.3.0-py3-none-any.whl', '2024-01-01T00:00:00Z'),
        makeSimpleFile('pkg-13.0.3.tar.gz', '2024-01-01T00:00:00Z'),
      ],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await spellingProxy.handleRequest(
      makeReq('/simple/pkg/', { accept: 'application/vnd.pypi.simple.v1+json' }),
      res,
    );
    const result = responseBody(res);
    expect(
      (result['files'] as Record<string, unknown>[]).map((f) => f['filename']),
    ).toEqual(['pkg-13.0.2-py3-none-any.whl']);
    expect(result['versions']).toEqual(['13.0.2']);
  });

  it('blocks 2.28 when 2.28.0 is malicious (simple API)', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28', '2.29.0'],
      files: [
        makeSimpleFile('requests-2.28.tar.gz', '2024-01-01T00:00:00Z'),
        makeSimpleFile('requests-2.29.0.tar.gz', '2024-01-01T00:00:00Z'),
      ],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await maliciousProxy.handleRequest(
      makeReq('/simple/requests/', { accept: 'application/vnd.pypi.simple.v1+json' }),
      res,
    );
    const files = responseBody(res)['files'] as Record<string, unknown>[];
    expect(files.map((f) => f['filename'])).toEqual(['requests-2.29.0.tar.gz']);
  });

  it('blocks the download of a malicious version spelled differently in the filename', async () => {
    const data = {
      meta: { 'api-version': '1.0' },
      name: 'requests',
      versions: ['2.28.0'],
      files: [makeSimpleFile('requests-2.28.0.0-py3-none-any.whl', '2024-01-01T00:00:00Z')],
    };
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data, headers: {} });
    const res = makeRes();
    await maliciousProxy.handleRequest(
      makeReq('/packages/requests-2.28.0.0-py3-none-any.whl'),
      res,
    );
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('blocks all releases of a fully malicious package (JSON API)', async () => {
    const data = {
      info: { name: 'evil-pkg', version: '1.0.0' },
      last_serial: 1,
      releases: { '1.0.0': [makeMetadataFile('2024-01-01T00:00:00Z')] },
      urls: [],
    };
    const res = await maliciousHandle('/pypi/evil-pkg/json', data);
    const result = responseBody(res);
    expect(Object.keys(result['releases'] as Record<string, unknown>)).toEqual([]);
  });

  it('blocks a specific malicious release while keeping safe ones (JSON API)', async () => {
    const data = {
      info: { name: 'requests', version: '2.29.0' },
      last_serial: 1,
      releases: {
        '2.28.0': [makeMetadataFile('2024-01-01T00:00:00Z')], // malicious → blocked
        '2.29.0': [makeMetadataFile('2024-01-10T00:00:00Z')], // safe → allowed
      },
      urls: [],
    };
    const res = await maliciousHandle('/pypi/requests/json', data);
    const result = responseBody(res);
    expect(Object.keys(result['releases'] as Record<string, unknown>)).toEqual(['2.29.0']);
  });
});
