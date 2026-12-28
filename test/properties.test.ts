import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { clipExcerpt } from '../src/excerpt';
import { buildClipPath, canonicalizeUrl } from '../src/url';

it('identifies the same post across X aliases, query strings and fragments', () => {
  return fc.assert(
    fc.property(
      fc.constantFrom('twitter.com', 'mobile.twitter.com', 'www.x.com', 'x.com'),
      fc.bigInt({ min: 1n, max: 2n ** 64n - 1n }),
      fc.string(),
      (host, id, query) => {
        const url = canonicalizeUrl(`http://${host}/user/status/${id}?q=${encodeURIComponent(query)}#top`);
        expect(url.href).toBe(`https://x.com/i/web/status/${id}`);
        expect(canonicalizeUrl(url.href).href).toBe(url.href);
      },
    ),
  );
});

it('keeps long Unicode titles inside one portable filename under clips/', () => {
  const part = fc.constantFrom('🐟', '語', 'a', ' ', '.', '/', '\\', '?', ':', '<', '>', '|', '*', '"');
  return fc.assert(
    fc.property(fc.array(part), fc.integer({ min: 1, max: 120 }), (prefix, length) => {
      const path = buildClipPath(prefix.join('') + '🐟語'.repeat(length));
      expect(path).toMatch(/^clips\/[^/\\?<>:"|*]+\.md$/u);
      expect(new TextEncoder().encode(path.slice('clips/'.length)).length).toBeLessThanOrEqual(255);
    }),
  );
});

it('clips plain text at 100 UTF-16 units without splitting the last character', () => {
  return fc.assert(
    fc.property(fc.integer({ min: 0, max: 101 }), fc.integer({ min: 1, max: 60 }), (a, b) => {
      const plain = '文'.repeat(a) + '🐟'.repeat(b);
      const excerpt = clipExcerpt(plain);
      expect(excerpt).not.toMatch(/\p{Surrogate}/u);
      // 魚はUTF-16の2単位を使う。残りが奇数のときは1単位使わない。
      const fullFish = Math.floor((100 - Math.min(a, 100)) / 2);
      const expected =
        plain.length <= 100 ? plain : '文'.repeat(Math.min(a, 100)) + '🐟'.repeat(fullFish) + '…';
      expect(excerpt).toBe(expected);
    }),
  );
});
