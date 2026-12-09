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

const RECEIVED_AT = '2026-12-09T00:00:00.000Z';
const QIITA = 'https://qiita.com/alice/items/abc';
const ARTICLE = '---\ntitle: Worker設計\nauthor: alice\n---\n## 概要\n\nQueueで重い処理を分離する。';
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
  criteria: Record<string, string | null>;
}

/** 質問IDごとに、選ぶ選択肢（キーか、説明に書いたURL）とその確率。 */
type Picks = Record<string, [option: string, probability: number]>;

/**
 * Decisions APIの応答。SDKは確率の合計と最大値まで検証するので、届いた質問の選択肢から
 * 分布を組み立てる。選ばなかった選択肢へ残りを均等に配る。
 */
function decisionReply(questions: Record<string, DecisionQuestionBody>, picks: Picks): Response {
  const answers = Object.fromEntries(
    Object.entries(questions).map(([id, question]) => {
      const keys = Object.keys(question.criteria);
      const [option, probability] = picks[id] ?? [keys[0] ?? '', 1 / keys.length];
      const choice = keys.includes(option)
        ? option
        : (keys.find((key) => question.criteria[key] === option) ?? '');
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

/**
 * `decisions`は呼ばれた順に返すPicks。`postText`はXのPost本文。
 * 記事の取得、GitHub、ToolStateは実物のコードを通す。
 */
function mockWorld(options: {
  decisions: (Picks | Response)[];
  postText?: string;
  model?: Response[];
}): Recorded {
  const recorded: Recorded = { decisionBodies: [], modelBodies: [], savedPaths: [], savedMarkdown: '' };
  let decisionCall = 0;
  let modelCall = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/decisions')) {
      const body = JSON.parse(String(init?.body));
      recorded.decisionBodies.push(body);
      const next = options.decisions[decisionCall];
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
  it('saves an article after one decision and asks the model only for the reply', async () => {
    const queued: TranslateJob[] = [];
    const recorded = mockWorld({
      decisions: [{ kind: ['article', 0.95], language: ['en', 0.9] }],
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
    // 言語はDecisionモデルが決め、日本語以外なら今までどおり翻訳を積む（ADR 0027）。
    expect(queued).toEqual([{ version: 1, path: 'clips/Worker設計.md', sha: 'new-sha' }]);
    expect(turn?.saved).toEqual([{ path: 'clips/Worker設計.md', title: 'Worker設計' }]);
    expect(turn?.reply).toBe('置いておいたわ。');

    // 判断はページ1つにつき1回。本文と質問をまとめて送る。
    expect(recorded.decisionBodies).toHaveLength(1);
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
    expect(String(toolOutputs(turn?.appended ?? [], 'load_content')[0]?.body)).toContain(
      'Queueで重い処理を分離する。',
    );
  });

  it('follows an introduction post to the article it links and saves only that', async () => {
    const recorded = mockWorld({
      postText: `この記事よかった ${QIITA}`,
      decisions: [
        { kind: ['introduction', 0.92], language: ['ja', 0.97], target: [QIITA, 0.9] },
        { kind: ['article', 0.96], language: ['ja', 0.98] },
      ],
    });

    const turn = await run(`<${POST}>`);

    // 紹介していたPostは保存しない（ADR 0012）。
    expect(recorded.savedPaths).toEqual(['clips/Worker設計.md']);
    expect(Object.values(recorded.decisionBodies[0]?.questions.target?.criteria ?? {})).toContain(QIITA);
    // 2段目はリンク先の判断だけで、もう先は追わない。
    expect(recorded.decisionBodies[1]?.questions.target).toBeUndefined();
    expect(toolCalls(turn?.appended ?? []).map((call) => call.toolName)).toEqual([
      'load_content',
      'load_content',
      'save_loaded',
    ]);
    expect(turn?.saved).toEqual([{ path: 'clips/Worker設計.md', title: 'Worker設計' }]);
    expect(recorded.modelBodies).toHaveLength(1);
  });

  it('leaves the turn to the agent when the decision is not confident', async () => {
    const recorded = mockWorld({
      postText: `これ ${QIITA}`,
      decisions: [{ kind: ['introduction', 0.6], language: ['ja', 0.9], target: [QIITA, 0.9] }],
    });

    expect(await run(POST)).toBeUndefined();
    expect(recorded.savedPaths).toEqual([]);
    expect(recorded.modelBodies).toEqual([]);
  });

  it('leaves the turn to the agent when the linked page is not an article', async () => {
    const recorded = mockWorld({
      postText: `これ ${QIITA}`,
      decisions: [
        { kind: ['introduction', 0.9], language: ['ja', 0.9], target: [QIITA, 0.9] },
        { kind: ['not_article', 0.9], language: ['ja', 0.9] },
      ],
    });

    expect(await run(POST)).toBeUndefined();
    expect(recorded.savedPaths).toEqual([]);
  });

  it('leaves the turn to the agent when the language is unsure', async () => {
    const recorded = mockWorld({ decisions: [{ kind: ['article', 0.95], language: ['ja', 0.55] }] });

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
