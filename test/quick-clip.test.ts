import type { ModelMessage } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGitHubTokenCache } from '../src/github';
import { linkCandidates, runQuickClip, soleUrl } from '../src/quick-clip';
import type { TranslateJob } from '../src/types';
import { base64ToUtf8 } from '../src/utils';
import {
  generatePrivateKeyPem,
  htmlResponse,
  jsonResponse,
  makeEnv,
  modelResponse,
  resetClips,
} from './helpers';

const RECEIVED_AT = '2026-12-11T00:00:00.000Z';
const QIITA = 'https://qiita.com/alice/items/abc';
const ARTICLE = '---\ntitle: Worker設計\nauthor: alice\n---\n## 概要\n\nQueueで重い処理を分離する。';
const WEB_ARTICLE = 'https://blog.example.com/posts/artifacts';
const WEB_REF = 'https://docs.example.com/reference';
const POST = 'https://x.com/bob/status/123';

let privateKeyPem: string;

beforeEach(async () => {
  resetGitHubTokenCache();
  await resetClips();
  privateKeyPem = await generatePrivateKeyPem();
});

afterEach(() => vi.restoreAllMocks());

interface DecisionQuestionBody {
  type: string;
  instructions?: string;
  criteria?: Record<string, string | null>;
}

/** choiceは[選択肢, 確率]、boolean(noul)はP(true)の数値。 */
type PickValue = [option: string, probability: number] | number;
type Picks = Record<string, PickValue | undefined>;

/**
 * Decisions APIの応答。SDKは確率の合計と最大値まで検証するので、届いた質問の種別に合わせて
 * 応答を組み立てる。
 */
function decisionReply(questions: Record<string, DecisionQuestionBody>, picks: Picks): Response {
  const answers = Object.fromEntries(
    Object.entries(questions).map(([id, question]) => {
      const pick = picks[id];
      if (question.type === 'noul') {
        const probability = typeof pick === 'number' ? pick : 0.5;
        return [
          id,
          { type: 'noul', noul: probability, confidence: Math.max(probability, 1 - probability) },
        ];
      }
      const criteria = question.criteria ?? {};
      const keys = Object.keys(criteria);
      const [option, probability] = Array.isArray(pick) ? pick : [keys[0] ?? '', 1 / keys.length];
      const choice = keys.includes(option)
        ? option
        : (keys.find((key) => criteria[key] === option) ?? '');
      const rest = (1 - probability) / (keys.length - 1);
      const probabilities = Object.fromEntries(
        keys.map((key) => [key, key === choice ? probability : rest]),
      );
      return [id, { type: 'choice', choice, confidence: probability, probabilities }];
    }),
  );
  return jsonResponse({ answers, usage: { total_input_tokens: 100, total_output_tokens: 0 } });
}

interface Recorded {
  decisionBodies: { input: unknown; questions: Record<string, DecisionQuestionBody> }[];
  modelBodies: Record<string, unknown>[];
  savedPaths: string[];
  savedMarkdown: string;
}

type DecisionHandler = (
  questions: Record<string, DecisionQuestionBody>,
  body: { input: unknown; questions: Record<string, DecisionQuestionBody> },
) => Picks | Response;

/**
 * `decisions`は配列なら呼ばれた順に返し、関数なら質問内容に応じて返す（並列呼び出しでも順序に依存しない）。
 * 記事の取得、GitHub、ToolStateは実物のコードを通す。
 */
function mockWorld(options: {
  decisions: (Picks | Response)[] | DecisionHandler;
  postText?: string;
  webPages?: Record<string, { title: string; markdown: string }>;
  model?: Response[];
}): Recorded {
  const recorded: Recorded = { decisionBodies: [], modelBodies: [], savedPaths: [], savedMarkdown: '' };
  let decisionCall = 0;
  let modelCall = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/decisions')) {
      const body = JSON.parse(String(init?.body)) as {
        input: unknown;
        questions: Record<string, DecisionQuestionBody>;
      };
      recorded.decisionBodies.push(body);
      const next =
        typeof options.decisions === 'function'
          ? options.decisions(body.questions, body)
          : options.decisions[decisionCall];
      decisionCall += 1;
      if (!next) throw new Error(`unexpected decision call #${decisionCall}`);
      return next instanceof Response ? next : decisionReply(body.questions, next);
    }
    if (url.includes(':generateContent')) {
      recorded.modelBodies.push(JSON.parse(String(init?.body)));
      const reply = (options.model ?? [modelResponse([{ text: '置いておいたわ。' }])])[modelCall];
      modelCall += 1;
      if (!reply) throw new Error(`unexpected model call #${modelCall}`);
      return reply;
    }
    if (url.includes('/app/installations/') && method === 'POST') {
      return jsonResponse({ token: 'installation-token', expires_at: '2099-01-01T00:00:00Z' });
    }
    if (url === QIITA) return htmlResponse('<title>Worker設計</title>');
    if (url === `${QIITA}.md`) return new Response(ARTICLE, { status: 200 });
    if (options.webPages?.[url]) {
      return htmlResponse(`<title>${options.webPages[url].title}</title>`);
    }
    if (url === 'https://api.firecrawl.dev/v2/scrape' && method === 'POST') {
      const targetUrl = String(JSON.parse(String(init?.body)).url);
      const page = options.webPages?.[targetUrl];
      if (!page) return jsonResponse({ success: false }, 404);
      return jsonResponse({
        success: true,
        data: { markdown: page.markdown, metadata: { title: page.title } },
      });
    }
    if (url.startsWith('https://api.x.com/2/tweets/')) {
      return jsonResponse({
        data: { id: '123', text: options.postText ?? '', author_id: 'u1' },
        includes: { users: [{ id: 'u1', name: 'Bob', username: 'bob' }] },
      });
    }
    if (url.startsWith('https://x.com/')) return htmlResponse('<title>Post</title>');
    if (url.includes('/repos/example/clips/contents/') && method === 'GET') {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    if (url.includes('/repos/example/clips/contents/') && method === 'PUT') {
      recorded.savedPaths.push(decodeURIComponent(url.split('/contents/')[1] ?? ''));
      recorded.savedMarkdown = base64ToUtf8(JSON.parse(String(init?.body)).content);
      return jsonResponse(
        { content: { sha: 'new-sha', html_url: 'https://github.com/example/clips/blob/main/clip.md' } },
        201,
      );
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  });
  return recorded;
}

function toolCalls(messages: ModelMessage[]): { toolName: string; input: unknown }[] {
  return messages.flatMap((message) =>
    message.role === 'assistant' && Array.isArray(message.content)
      ? message.content.flatMap((part) =>
          part.type === 'tool-call' ? [{ toolName: part.toolName, input: part.input }] : [],
        )
      : [],
  );
}

function toolOutputs(messages: ModelMessage[], toolName: string): Record<string, unknown>[] {
  return messages.flatMap((message) =>
    message.role === 'tool'
      ? message.content.flatMap((part) =>
          part.type === 'tool-result' && part.toolName === toolName && part.output.type === 'json'
            ? [part.output.value as Record<string, unknown>]
            : [],
        )
      : [],
  );
}

function run(text: string, env = makeEnv({ GITHUB_APP_PRIVATE_KEY: privateKeyPem })) {
  return runQuickClip({ env, history: [], userText: text, receivedAt: RECEIVED_AT });
}

describe('soleUrl', () => {
  it('reads a Slack-wrapped URL and undoes its escaping', () => {
    expect(soleUrl('<https://example.com/a?x=1&amp;y=2>')).toBe('https://example.com/a?x=1&y=2');
    expect(soleUrl(' <https://example.com/a|example.com/a> ')).toBe('https://example.com/a');
    expect(soleUrl('https://example.com/a')).toBe('https://example.com/a');
  });

  it('leaves a message with any words besides the URL to the agent', () => {
    expect(soleUrl('<https://example.com/one|one> これどう思う？')).toBeUndefined();
    expect(soleUrl('これ保存しないで <https://example.com/one>')).toBeUndefined();
    expect(soleUrl('こんばんは')).toBeUndefined();
  });
});

describe('linkCandidates', () => {
  it('lists links once, without images, the page itself or text glued after the URL', () => {
    const markdown = [
      'これ良かった https://example.com/post。https://example.com/post',
      '![画像](https://pbs.twimg.com/media/a.jpg)',
      '[解説](https://example.com/guide?a=1&b=2)',
      'https://x.com/bob/status/123',
      'https://example.com/next記事も',
    ].join('\n');
    expect(linkCandidates(markdown, ['https://x.com/bob/status/123'])).toEqual([
      'https://example.com/post',
      'https://example.com/guide?a=1&b=2',
      'https://example.com/next',
    ]);
  });
});

describe('quick clip', () => {
  it('skips the kind question for deterministic article sources and asks only language', async () => {
    const queued: TranslateJob[] = [];
    const recorded = mockWorld({
      decisions: [{ language: ['en', 0.9] }],
    });

    const turn = await run(
      QIITA,
      makeEnv({
        GITHUB_APP_PRIVATE_KEY: privateKeyPem,
        TRANSLATE_QUEUE: {
          send: async (job: TranslateJob) => {
            queued.push(job);
          },
        } as unknown as Queue<TranslateJob>,
      }),
    );

    expect(recorded.savedPaths).toEqual(['clips/Worker設計.md']);
    expect(recorded.savedMarkdown).toContain('Queueで重い処理を分離する。');
    expect(queued).toEqual([{ version: 1, path: 'clips/Worker設計.md', sha: 'new-sha' }]);
    expect(turn?.saved).toEqual([{ path: 'clips/Worker設計.md', title: 'Worker設計' }]);
    expect(turn?.reply).toBe('置いておいたわ。');

    // Qiitaはfetcherのsourceで元記事と確定するので、kindを聞かずにlanguageだけ聞く（ADR 0040）。
    expect(recorded.decisionBodies).toHaveLength(1);
    expect(Object.keys(recorded.decisionBodies[0]?.questions ?? {})).toEqual(['language']);
    expect(JSON.stringify(recorded.decisionBodies[0]?.input)).toContain('Queueで重い処理を分離する。');

    // 生成モデルは返信を書く1回だけで、ツールは呼ばせない。
    expect(recorded.modelBodies).toHaveLength(1);
    expect(recorded.modelBodies[0]?.toolConfig).toMatchObject({
      functionCallingConfig: { mode: 'NONE' },
    });

    // 会話には、エージェントが自分で呼んだときと同じ形で残る。続く質問は手元の本文で答えられる。
    expect(turn?.appended.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
    ]);
    expect(toolCalls(turn?.appended ?? [])).toEqual([
      { toolName: 'load_content', input: { url: QIITA } },
      {
        toolName: 'save_loaded',
        input: {
          loaded_ref: toolOutputs(turn?.appended ?? [], 'load_content')[0]?.loaded_ref,
          body_language: 'en',
        },
      },
    ]);
  });

  it('asks kind and language for a web page and saves it when classified as an article', async () => {
    const recorded = mockWorld({
      webPages: {
        [WEB_ARTICLE]: {
          title: 'Scaling Artifacts',
          markdown: '# Scaling Artifacts\n\nCloudflare Artifacts の設計について詳しく解説する。',
        },
      },
      decisions: [{ kind: ['article', 0.98], language: ['ja', 0.99] }],
    });

    const turn = await run(WEB_ARTICLE);

    expect(recorded.savedPaths).toEqual(['clips/Scaling-Artifacts.md']);
    expect(Object.keys(recorded.decisionBodies[0]?.questions ?? {}).sort()).toEqual([
      'kind',
      'language',
    ]);
    expect(turn?.saved).toEqual([{ path: 'clips/Scaling-Artifacts.md', title: 'Scaling Artifacts' }]);
  });

  it('identifies one target link via boolean questions, verifies match with the post, and saves only the target', async () => {
    const recorded = mockWorld({
      postText: `Cloudflare Artifactsの詳しい要約。${WEB_ARTICLE} 参考として ${WEB_REF} も関連する。`,
      webPages: {
        [WEB_ARTICLE]: {
          title: 'Scaling Artifacts',
          markdown: '# Scaling Artifacts\n\nGit互換のストレージを4,000万リポジトリまで広げた話。',
        },
      },
      decisions: (questions) => {
        if ('matches_post' in questions) return { matches_post: 0.97 };
        if ('link_001' in questions) return { link_001: 0.96, link_002: 0.04 };
        if (recorded.decisionBodies.length === 1) {
          return { kind: ['introduction', 0.9], language: ['ja', 0.99] };
        }
        return { kind: ['article', 0.99], language: ['ja', 0.98] };
      },
    });

    const turn = await run(`<${POST}>`);

    // 紹介していたPostは保存せず、本命のリンク先だけ保存する（ADR 0012、0040）。
    expect(recorded.savedPaths).toEqual(['clips/Scaling-Artifacts.md']);
    // 1回目(post kind/lang) + 2回目(link boolean) + 3回目並列(target kind/lang, matches_post) = 4回
    expect(recorded.decisionBodies).toHaveLength(4);
    const linkDecision = recorded.decisionBodies.find((body) => 'link_001' in body.questions);
    expect(linkDecision?.questions.link_001?.type).toBe('noul');
    expect(linkDecision?.questions.link_001?.instructions).toContain(WEB_ARTICLE);
    expect(linkDecision?.questions.link_002?.instructions).toContain(WEB_REF);
    const matchDecision = recorded.decisionBodies.find((body) => 'matches_post' in body.questions);
    expect(matchDecision?.questions.matches_post?.type).toBe('noul');
    expect(JSON.stringify(matchDecision?.input)).toContain('[紹介元の投稿]');
    expect(JSON.stringify(matchDecision?.input)).toContain('[リンク先のページ]');

    expect(toolCalls(turn?.appended ?? []).map((call) => call.toolName)).toEqual([
      'load_content',
      'load_content',
      'save_loaded',
    ]);
    expect(turn?.saved).toEqual([{ path: 'clips/Scaling-Artifacts.md', title: 'Scaling Artifacts' }]);
    expect(recorded.modelBodies).toHaveLength(1);
  });

  it('hands off to the agent when an introduction post recommends two or more links', async () => {
    const recorded = mockWorld({
      postText: `この2本おすすめ ${QIITA} と ${WEB_ARTICLE}`,
      decisions: [
        { kind: ['introduction', 0.95], language: ['ja', 0.99] },
        { link_001: 0.96, link_002: 0.93 },
      ],
    });

    expect(await run(POST)).toBeUndefined();
    expect(recorded.savedPaths).toEqual([]);
    expect(recorded.modelBodies).toEqual([]);
  });

  it('hands off to the agent when any link boolean decision is unsure', async () => {
    const recorded = mockWorld({
      postText: `この記事よかった ${QIITA} ちなみに ${WEB_REF}`,
      decisions: [
        { kind: ['introduction', 0.95], language: ['ja', 0.99] },
        { link_001: 0.95, link_002: 0.5 },
      ],
    });

    expect(await run(POST)).toBeUndefined();
    expect(recorded.savedPaths).toEqual([]);
    expect(recorded.modelBodies).toEqual([]);
  });

  it('hands off to the agent when an introduction post has no links in the body', async () => {
    const recorded = mockWorld({
      postText: 'OpenAIが対応したMCP Eventsの解説。OpenAI公式はリプ',
      decisions: [{ kind: ['introduction', 0.9], language: ['ja', 0.99] }],
    });

    expect(await run(POST)).toBeUndefined();
    // リンク候補が0本なので、リンク判定のDecisionは呼ばずにすぐエージェントへ渡す。
    expect(recorded.decisionBodies).toHaveLength(1);
    expect(recorded.savedPaths).toEqual([]);
    expect(recorded.modelBodies).toEqual([]);
  });

  it('hands off to the agent when the linked page does not match what the post introduced', async () => {
    const recorded = mockWorld({
      postText: `この記事よかった ${QIITA}`,
      decisions: (questions) => {
        if ('matches_post' in questions) return { matches_post: 0.05 };
        if ('link_001' in questions) return { link_001: 0.95 };
        if ('kind' in questions) return { kind: ['introduction', 0.95], language: ['ja', 0.99] };
        return { language: ['ja', 0.99] };
      },
    });

    expect(await run(POST)).toBeUndefined();
    expect(recorded.savedPaths).toEqual([]);
    expect(recorded.modelBodies).toEqual([]);
  });

  it('leaves the turn to the agent when the linked web page is not an article', async () => {
    const recorded = mockWorld({
      postText: `これ ${WEB_ARTICLE}`,
      webPages: {
        [WEB_ARTICLE]: { title: 'Sign in', markdown: 'Sign in to continue' },
      },
      decisions: (questions) => {
        if ('matches_post' in questions) return { matches_post: 0.95 };
        if ('link_001' in questions) return { link_001: 0.95 };
        if (recorded.decisionBodies.length === 1) {
          return { kind: ['introduction', 0.92], language: ['ja', 0.99] };
        }
        return { kind: ['not_article', 0.99], language: ['en', 0.99] };
      },
    });

    expect(await run(POST)).toBeUndefined();
    expect(recorded.savedPaths).toEqual([]);
    expect(recorded.modelBodies).toEqual([]);
  });

  it('replies without saving when the page is confidently classified as comment_only', async () => {
    const recorded = mockWorld({
      postText: '今日の勉強会楽しかった！',
      decisions: [{ kind: ['comment_only', 0.98], language: ['ja', 0.99] }],
      model: [modelResponse([{ text: 'それはただの感想ね、記事じゃないから保存していないわ。' }])],
    });

    const turn = await run(POST);

    expect(recorded.savedPaths).toEqual([]);
    expect(turn?.saved).toEqual([]);
    expect(turn?.reply).toBe('それはただの感想ね、記事じゃないから保存していないわ。');
    expect(toolCalls(turn?.appended ?? [])).toEqual([{ toolName: 'load_content', input: { url: POST } }]);
    expect(recorded.modelBodies).toHaveLength(1);
    expect(recorded.modelBodies[0]?.toolConfig).toMatchObject({
      functionCallingConfig: { mode: 'NONE' },
    });
  });

  it('replies without saving when the page is confidently classified as not_article', async () => {
    const recorded = mockWorld({
      webPages: {
        [WEB_ARTICLE]: { title: 'Sign in', markdown: 'Sign in to continue' },
      },
      decisions: [{ kind: ['not_article', 0.99], language: ['en', 0.99] }],
      model: [modelResponse([{ text: 'ログイン画面が返ってきたわ。記事じゃないから保存していないわよ。' }])],
    });

    const turn = await run(WEB_ARTICLE);

    expect(recorded.savedPaths).toEqual([]);
    expect(turn?.saved).toEqual([]);
    expect(turn?.reply).toBe('ログイン画面が返ってきたわ。記事じゃないから保存していないわよ。');
    expect(toolCalls(turn?.appended ?? [])).toEqual([
      { toolName: 'load_content', input: { url: WEB_ARTICLE } },
    ]);
    expect(recorded.modelBodies).toHaveLength(1);
  });

  it('leaves the turn to the agent when the kind decision is not confident', async () => {
    const recorded = mockWorld({
      postText: `これ ${QIITA}`,
      decisions: [{ kind: ['introduction', 0.6], language: ['ja', 0.9] }],
    });

    expect(await run(POST)).toBeUndefined();
    expect(recorded.savedPaths).toEqual([]);
    expect(recorded.modelBodies).toEqual([]);
  });

  it('leaves the turn to the agent when the language is unsure', async () => {
    const recorded = mockWorld({ decisions: [{ language: ['ja', 0.55] }] });

    expect(await run(QIITA)).toBeUndefined();
    expect(recorded.savedPaths).toEqual([]);
  });

  it('leaves the turn to the agent without retrying when the Decisions API fails', async () => {
    const recorded = mockWorld({
      decisions: [jsonResponse({ error: { code: 503, message: 'unavailable' } }, 503)],
    });

    expect(await run(QIITA)).toBeUndefined();
    expect(recorded.decisionBodies).toHaveLength(1);
    expect(recorded.savedPaths).toEqual([]);
    expect(recorded.modelBodies).toEqual([]);
  });

  it('does nothing for a message that is not a lone URL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    expect(await run(`<${QIITA}> これ保存しないで要約だけして`)).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
