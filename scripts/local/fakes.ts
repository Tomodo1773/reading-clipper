import { Response, type Request } from 'miniflare';

export const article = 'https://qiita.com/alice/items/abc';
export const title = 'Worker設計';
export const body = 'Queueで重い処理を分離する。';
export const reply = '記事を保存したよ。';
export const signingSecret = 'local-signing-secret';

interface File {
  path: string;
  content: string;
  sha: string;
  html_url: string;
}

// 全WorkerのoutboundServiceをここで終端する。未登録の宛先は実ネットワークへ渡さない。
export class Fakes {
  files = new Map<string, File>();
  posts: URLSearchParams[] = [];
  blocked: string[] = [];
  generations = 0;
  failWrites = false;

  fetch = async (request: Request): Promise<Response> => {
    const { hostname, pathname } = new URL(request.url);
    if (request.url === article) {
      return new Response(`<html><head><title>${title}</title></head></html>`, {
        headers: { 'content-type': 'text/html' },
      });
    }
    if (request.url === `${article}.md`) {
      return new Response(`---\ntitle: ${title}\nauthor: alice\n---\n## 概要\n\n${body}`);
    }
    if (hostname === 'slack.com') {
      if (pathname === '/api/auth.test') {
        return Response.json({ ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', team_id: 'T_LOCAL' });
      }
      if (pathname === '/api/reactions.add') return Response.json({ ok: true });
      if (pathname === '/api/conversations.open')
        return Response.json({ ok: true, channel: { id: 'D_LOCAL' } });
      if (pathname === '/api/chat.postMessage') {
        this.posts.push(new URLSearchParams(await request.text()));
        return Response.json({ ok: true, ts: `1700000000.${this.posts.length}` });
      }
    }
    if (hostname === 'gateway.ai.cloudflare.com') {
      if (pathname.endsWith('/decisions')) {
        const { questions } = (await request.json()) as {
          questions: { language: { criteria: Record<string, string> } };
        };
        const keys = Object.keys(questions.language.criteria);
        const choice = keys.find((key) => key === 'ja' || questions.language.criteria[key] === 'ja');
        const probabilities = Object.fromEntries(keys.map((key) => [key, Number(key === choice)]));
        return Response.json({
          answers: { language: { type: 'choice', choice, confidence: 1, probabilities } },
          usage: { total_input_tokens: 1, total_output_tokens: 0 },
        });
      }
      if (pathname.endsWith(':generateContent')) {
        this.generations++;
        return Response.json({
          candidates: [{ content: { role: 'model', parts: [{ text: reply }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        });
      }
    }
    if (hostname === 'api.github.com') {
      if (pathname === '/app/installations/123/access_tokens') {
        return Response.json({ token: 'local', expires_at: '2099-01-01T00:00:00Z' });
      }
      if (decodeURIComponent(pathname) === '/repos/example/clips/git/trees/HEAD:clips') {
        const tree = [...this.files.keys()].map((path) => ({
          path: path.slice('clips/'.length),
          type: 'blob',
        }));
        return Response.json({ tree, truncated: false });
      }
      const prefix = '/repos/example/clips/contents/';
      if (pathname.startsWith(prefix))
        return this.contents(request, decodeURIComponent(pathname.slice(prefix.length)));
    }
    this.blocked.push(`${request.method} ${hostname}${pathname}`);
    return new Response('Outbound request blocked', { status: 403 });
  };

  private async contents(request: Request, path: string): Promise<Response> {
    const previous = this.files.get(path);
    if (request.method === 'GET') {
      return previous
        ? Response.json({ ...previous, encoding: 'base64' })
        : Response.json({}, { status: 404 });
    }
    const update = (await request.json()) as { sha?: string; content?: string };
    if (update.sha !== previous?.sha) return Response.json({}, { status: 409 });
    if (request.method === 'DELETE' && previous) {
      this.files.delete(path);
      return Response.json({});
    }
    if (request.method !== 'PUT' || !update.content || this.failWrites)
      return Response.json({}, { status: 403 });
    const file = {
      path,
      sha: crypto.randomUUID(),
      content: update.content,
      html_url: `https://github.com/example/clips/blob/main/${path}`,
    };
    this.files.set(path, file);
    return Response.json({ content: file }, { status: previous ? 200 : 201 });
  }
}
