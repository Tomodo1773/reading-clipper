import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createGitHubAppJwt,
  listGitHubClipFiles,
  resetGitHubTokenCache,
  searchGitHubCode,
} from '../src/github';
import { requestUrl, generateGitHubAppKeyPair, jsonResponse, makeEnv } from './helpers';

afterEach(() => {
  vi.restoreAllMocks();
  resetGitHubTokenCache();
});

function base64UrlToBytes(value: string): Uint8Array {
  const padded = value
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

describe('GitHub App JWT', () => {
  it('signs a JWT with a PKCS#8 PEM private key', async () => {
    const { privateKeyPem, publicKey } = await generateGitHubAppKeyPair();
    const jwt = await createGitHubAppJwt('12345', privateKeyPem, 1_700_000_000);
    const [header, payload, signature] = jwt.split('.');

    expect(JSON.parse(new TextDecoder().decode(base64UrlToBytes(header!)))).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload!)))).toEqual({
      iat: 1_699_999_940,
      exp: 1_700_000_540,
      iss: '12345',
    });
    await expect(
      crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        publicKey,
        base64UrlToBytes(signature!),
        new TextEncoder().encode(`${header}.${payload}`),
      ),
    ).resolves.toBe(true);
  });

  it('rejects the legacy PKCS#1 PEM format', async () => {
    await expect(
      createGitHubAppJwt('12345', '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'),
    ).rejects.toMatchObject({ message: 'GitHub App private key must be a PKCS#8 PEM' });
  });
});

describe('GitHub Code Search', () => {
  it('uses an installation token and keeps only clips from the configured repository', async () => {
    const { privateKeyPem } = await generateGitHubAppKeyPair();
    let searched: URL | undefined;
    let searchHeaders: Headers | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(requestUrl(input));
      if (url.pathname.includes('/app/installations/')) {
        return jsonResponse({ token: 'installation-token', expires_at: '2099-01-01T00:00:00Z' }, 201);
      }
      if (url.pathname === '/search/code') {
        searched = url;
        searchHeaders = new Headers(init?.headers);
        return jsonResponse({
          total_count: 3,
          incomplete_results: false,
          items: [
            {
              path: 'clips/設計.md',
              sha: 'sha-1',
              html_url: 'https://github.com/example/clips/blob/main/clips/x.md',
              repository: { full_name: 'example/clips' },
              text_matches: [{ property: 'content', fragment: '前後 オントロジー 前後' }],
            },
            {
              path: 'clips/README.md',
              sha: 'sha-2',
              html_url: 'https://github.com/example/clips/blob/main/clips/README.md',
              repository: { full_name: 'example/clips' },
              text_matches: [{ property: 'path', fragment: 'clips/README.md' }],
            },
            {
              path: 'clips/other.md',
              sha: 'sha-3',
              html_url: 'https://github.com/other/repo/blob/main/clips/other.md',
              repository: { full_name: 'other/repo' },
            },
          ],
        });
      }
      throw new Error(`unexpected request: ${url.href}`);
    });

    const matches = await searchGitHubCode(
      makeEnv({ GITHUB_APP_PRIVATE_KEY: privateKeyPem }),
      'オントロジー',
    );

    expect(searchHeaders?.get('authorization')).toBe('Bearer installation-token');
    expect(searchHeaders?.get('accept')).toBe('application/vnd.github.text-match+json');
    expect(searched?.searchParams.get('q')).toBe(
      'オントロジー in:file,path repo:example/clips path:clips/ extension:md',
    );
    expect(searched?.searchParams.get('per_page')).toBe('5');
    expect(matches).toEqual([
      {
        path: 'clips/設計.md',
        sha: 'sha-1',
        htmlUrl: 'https://github.com/example/clips/blob/main/clips/x.md',
        snippet: '前後 オントロジー 前後',
      },
    ]);
  });

  it('does not turn incomplete search results into a false not-found', async () => {
    const { privateKeyPem } = await generateGitHubAppKeyPair();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(requestUrl(input));
      return url.pathname.includes('/app/installations/')
        ? jsonResponse({ token: 'installation-token', expires_at: '2099-01-01T00:00:00Z' }, 201)
        : jsonResponse({ total_count: 1, incomplete_results: true, items: [] });
    });

    await expect(
      searchGitHubCode(makeEnv({ GITHUB_APP_PRIVATE_KEY: privateKeyPem }), '設計'),
    ).rejects.toMatchObject({ message: 'GitHub code search returned incomplete results' });
  });
});

describe('GitHub clip tree', () => {
  function mockTree(payload: unknown, privateKeyPem: string) {
    const requested: { url?: URL } = {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(requestUrl(input));
      if (url.pathname.includes('/app/installations/')) {
        return jsonResponse({ token: 'installation-token', expires_at: '2099-01-01T00:00:00Z' }, 201);
      }
      if (url.pathname.endsWith('/git/trees/HEAD:clips')) {
        requested.url = url;
        return jsonResponse(payload);
      }
      throw new Error(`unexpected request: ${url.href}`);
    });
    return { requested, env: makeEnv({ GITHUB_APP_PRIVATE_KEY: privateKeyPem }) };
  }

  it('restores the clips/ prefix and drops everything that is not a saved clip', async () => {
    const { privateKeyPem } = await generateGitHubAppKeyPair();
    const { requested, env } = mockTree(
      {
        truncated: false,
        tree: [
          { path: '会議でメンバーが黙るのは、当事者意識の問題ではない｜hatamasa.md', type: 'blob', sha: 'a' },
          { path: 'README.md', type: 'blob', sha: 'b' },
          { path: 'cover.png', type: 'blob', sha: 'c' },
          { path: 'drafts', type: 'tree', sha: 'd' },
        ],
      },
      privateKeyPem,
    );

    await expect(listGitHubClipFiles(env)).resolves.toEqual([
      'clips/会議でメンバーが黙るのは、当事者意識の問題ではない｜hatamasa.md',
    ]);
    // サブツリーを名指すので、リポジトリ全体の再帰取得にはならない。
    expect(requested.url?.pathname).toBe('/repos/example/clips/git/trees/HEAD:clips');
    expect(requested.url?.search).toBe('');
  });

  it('fails instead of reporting a partial scan when the tree is truncated', async () => {
    const { privateKeyPem } = await generateGitHubAppKeyPair();
    // 全件を見ていない以上、走査した結果として扱ってはならない（ADR 0031）。
    const { env } = mockTree(
      { truncated: true, tree: [{ path: 'a.md', type: 'blob', sha: 'a' }] },
      privateKeyPem,
    );
    await expect(listGitHubClipFiles(env)).rejects.toMatchObject({
      message: 'GitHub clip tree was truncated',
      stage: 'github',
    });
  });
});
