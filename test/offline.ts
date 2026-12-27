import { afterEach, vi } from 'vitest';

// fetchの失敗を捕捉して別経路で成功したときも、モック漏れとして検出する。
// URLに含まれる認証情報やクエリは記録しない。
const unexpected: string[] = [];
vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
  const origin = new URL(input instanceof Request ? input.url : String(input)).origin;
  unexpected.push(origin);
  throw new Error(`Unmocked fetch to ${origin}`);
});

afterEach(() => {
  if (unexpected.length) throw new Error(`Mock all outbound fetch calls: ${unexpected.splice(0).join(', ')}`);
});
