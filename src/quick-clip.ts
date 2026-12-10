import {
  experimental_decide as decide,
  type Experimental_DecisionAnswer as DecisionAnswer,
  type Experimental_DecisionQuestion as DecisionQuestion,
  type JSONValue,
  type ModelMessage,
} from 'ai';
import { createProvider } from './ai';
import { type ChatTurn, replyToPreparedTurn } from './chat';
import { logFailure } from './errors';
import { loadContentTool, saveLoadedTool } from './tools';
import type { Env, SavedClip } from './types';

/**
 * この確率に届かない答えは採らず、今までのエージェントへ任せる（ADR 0039）。
 * Decisionモデルの確率は較正されているので、0.8は「5回に1回は外れうる」の意味になる。
 * 外したときの損（違う記事を保存する）の方が、任せたときの損（数秒とトークン）より重い。
 */
const MIN_CONFIDENCE = 0.8;

/**
 * Decisionモデルへ渡す本文の長さ。紹介ポストかどうかも言語も、冒頭で決まる。
 * リンク先の候補は本文ではなく選択肢の側に全部並べるので、ここで切っても候補は落ちない。
 */
const DECISION_INPUT_CHARS = 8_000;

/** 選択肢は2〜255個。「どれでもない」を1つ足すので、リンクは254本まで。 */
const MAX_LINK_OPTIONS = 254;

/**
 * コードで組み立てたツール呼び出しには、Gemini 3以降が求めるthoughtSignatureが無い。
 * 外から差し込んだ呼び出しのためにGoogleが用意している値を明示して付ける。
 * 付けなくてもproviderが同じ値を入れるが、そのたびに警告が出る。
 */
const SKIP_THOUGHT_SIGNATURE = {
  google: { thoughtSignature: 'skip_thought_signature_validator' },
};

const SLACK_LINK = /^<(https?:\/\/[^\s|>]+)(?:\|[^>]*)?>$/u;
const BARE_URL = /^https?:\/\/\S+$/u;

/**
 * メッセージがURL1本だけなら、そのURLを返す。それ以外は何も返さない。
 *
 * SlackはURLを`<https://...>`や`<https://...|表示名>`で包み、`&`を`&amp;`に置き換えて届ける。
 * 一言でも添えてあれば、何をしてほしいかはモデルが読むので、ここでは扱わない。
 */
export function soleUrl(text: string): string | undefined {
  const trimmed = text.trim();
  const raw = SLACK_LINK.exec(trimmed)?.[1] ?? (BARE_URL.test(trimmed) ? trimmed : undefined);
  if (!raw) return undefined;
  const url = raw.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  try {
    new URL(url);
  } catch {
    return undefined;
  }
  return url;
}

/**
 * 画像を除いた、本文中のリンク。紹介ポストのリンク先の候補になる。
 *
 * URLに使える文字はASCIIに限る。Xの本文では展開したURLの直後に日本語が続くことがあり、
 * 空白で区切ると後ろの文まで巻き込む。
 */
const LINK = /(!\[[^\]]*\]\()?(https?:\/\/[A-Za-z0-9\-._~:/?#@!$&*+,;=%]+)/gu;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/u;

export function linkCandidates(markdown: string, exclude: string[]): string[] {
  const seen = new Set(exclude);
  const links: string[] = [];
  for (const match of markdown.matchAll(LINK)) {
    if (match[1]) continue;
    const url = (match[2] ?? '').replace(TRAILING_PUNCTUATION, '');
    if (!url || seen.has(url)) continue;
    seen.add(url);
    links.push(url);
  }
  return links;
}

const KIND_QUESTION = {
  type: 'choice',
  instructions: '読み込んだページが、保存してあとで読む対象そのものかどうか。',
  criteria: {
    article:
      'それ自体が読み物。記事、ブログ、ドキュメント、論文、スライド、書き手が自分の言葉で知見や意見を述べた投稿。',
    introduction:
      '別の記事やページを紹介・共有するだけの短い投稿。読む価値の本体はリンク先にある（「この記事よかった」と一言添えてURLを貼っただけ、など）。',
    not_article: '読み物ではない。ログイン画面、同意画面、エラーページ、中身の無い中継ページ。',
  },
} as const satisfies DecisionQuestion;

const LANGUAGE_QUESTION = {
  type: 'choice',
  instructions: '本文の地の文が何語で書かれているか。コード、URL、固有名詞の言語では決めない。',
  criteria: { ja: '日本語', en: '英語', other: '日本語でも英語でもない' },
} as const satisfies DecisionQuestion;

/** 選択肢のキーはリンクの並び順。URLそのものは説明の側に置く（キーは短く制御文字の無い文字列に限られる）。 */
function linkKey(index: number): string {
  return `link_${String(index + 1).padStart(3, '0')}`;
}

function targetQuestion(links: string[]): DecisionQuestion {
  return {
    type: 'choice',
    instructions:
      'このページが別の記事を紹介する投稿だとしたら、紹介している本命の記事はどのリンクか。',
    criteria: Object.fromEntries([
      ['none', '本文中のどのリンクでもない'],
      ...links.map((url, index) => [linkKey(index), url]),
    ]),
  };
}

/** 確率が閾値に届いた選択肢だけを返す。届かなければ「決めない」。 */
function confidentChoice(
  answer: DecisionAnswer<DecisionQuestion> | undefined,
): { choice?: string; probability?: number } {
  if (answer?.type !== 'choice') return {};
  const probability = answer.probabilities?.[answer.choice];
  if (probability === undefined) return {};
  return probability >= MIN_CONFIDENCE ? { choice: answer.choice, probability } : { probability };
}

interface PageDecision {
  kind?: string;
  language?: string;
  target?: string;
}

interface LoadedPage {
  url: string;
  title: string;
  source: string;
  body: string;
}

/**
 * 読み込んだページ1つについて、Decisionモデルに1回だけ聞く。
 * 質問を1つのリクエストへまとめると、本文の入力は1回ぶんしか数えられない。
 *
 * 再試行はしない。失敗したらエージェントへ任せれば済み、待つ理由が無い。
 */
async function decidePage(env: Env, page: LoadedPage, links: string[]): Promise<PageDecision> {
  const withTarget = links.length > 0 && links.length <= MAX_LINK_OPTIONS;
  const questions: Record<string, DecisionQuestion> = {
    kind: KIND_QUESTION,
    language: LANGUAGE_QUESTION,
    ...(withTarget ? { target: targetQuestion(links) } : {}),
  };
  const input = [
    `タイトル: ${page.title}`,
    `URL: ${page.url}`,
    `取得元: ${page.source}`,
    '',
    page.body.slice(0, DECISION_INPUT_CHARS),
  ].join('\n');

  const result = await decide({
    model: createProvider(env).decisionModel(env.DECISION_MODEL),
    state: input,
    questions,
    maxRetries: 0,
  });

  const kind = confidentChoice(result.answers.kind);
  const language = confidentChoice(result.answers.language);
  const target = withTarget ? confidentChoice(result.answers.target) : {};
  const targetIndex = target.choice?.startsWith('link_')
    ? Number(target.choice.slice('link_'.length)) - 1
    : -1;

  // 閾値の妥当性は、実際の確率を見ないと詰められない。採否にかかわらず残す。
  console.log(
    JSON.stringify({
      decision: 'page',
      url: page.url,
      kind: result.answers.kind,
      language: result.answers.language,
      target: target.choice,
      targetProbability: target.probability,
      links: withTarget ? links.length : 0,
    }),
  );

  return {
    kind: kind.choice,
    language: language.choice,
    target: targetIndex >= 0 ? links[targetIndex] : undefined,
  };
}

/** エージェントがツールを呼んだときと同じ形で、呼び出しと結果を会話へ積む。 */
function toolStep(toolName: string, input: JSONValue, output: JSONValue): ModelMessage[] {
  const toolCallId = `quick_${crypto.randomUUID()}`;
  return [
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId, toolName, input, providerOptions: SKIP_THOUGHT_SIGNATURE },
      ],
    },
    {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId, toolName, output: { type: 'json', value: output } }],
    },
  ];
}

type LoadResult = Awaited<ReturnType<typeof loadContentTool>>;
type Loaded = Extract<LoadResult, { body: string }>;

/** 読めた結果だけを通す。失敗側にも`?: undefined`の同名の項目が付くので、`in`では絞れない。 */
function isLoaded(result: LoadResult): result is Loaded {
  return result.loaded && typeof result.body === 'string';
}

function fallback(reason: string, url: string): undefined {
  console.log(JSON.stringify({ quickClip: 'fallback', reason, url }));
  return undefined;
}

/**
 * URLだけが送られたターンを、モデルの往復なしで保存まで進める（ADR 0039）。
 *
 * 読み込み→（紹介ポストならリンク先を読み込み）→保存までをコードで回し、どれを保存するかは
 * Decisionモデルに決めさせる。生成モデルを呼ぶのは、保存後の返信を書く1回だけになる。
 *
 * 判断に自信が無いとき、読めなかったとき、Decisionモデルが失敗したときは何も返さない。
 * 呼び出し側は今までどおりエージェントでターンを回す。ここで書いたものは会話に残らないので、
 * やり直しても履歴は壊れない（取得した本文はToolStateに残り、同じrefで引き直される）。
 */
export async function runQuickClip(options: {
  env: Env;
  history: ModelMessage[];
  userText: string;
  receivedAt: string;
}): Promise<ChatTurn | undefined> {
  const url = soleUrl(options.userText);
  if (!url) return undefined;
  const { env } = options;
  const ownerId = env.TOOL_OWNER_ID;

  const prepared: ModelMessage[] = [{ role: 'user', content: options.userText }];
  const saved: SavedClip[] = [];
  try {
    const first = await loadContentTool(env, ownerId, { url });
    if (!isLoaded(first)) return fallback('load_failed', url);
    prepared.push(...toolStep('load_content', { url }, first));

    const decision = await decidePage(env, first, linkCandidates(first.body, [url, first.url]));
    let article = first;
    let language = decision.language;
    if (decision.kind === 'introduction') {
      // 紹介ポストの紹介ポストまでは追わない。2段目も読み物でなければエージェントへ任せる。
      if (!decision.target) return fallback('target_unsure', url);
      const second = await loadContentTool(env, ownerId, { url: decision.target });
      if (!isLoaded(second)) return fallback('target_load_failed', url);
      prepared.push(...toolStep('load_content', { url: decision.target }, second));
      const again = await decidePage(env, second, []);
      if (again.kind !== 'article') return fallback('target_not_article', url);
      article = second;
      language = again.language;
    } else if (decision.kind !== 'article') {
      return fallback(decision.kind ? `kind_${decision.kind}` : 'kind_unsure', url);
    }
    // 訳すかどうかは言語で決まる（ADR 0027）。自信の無い言語では保存しない。
    if (!language) return fallback('language_unsure', url);

    const saveArgs = { loaded_ref: article.loaded_ref, body_language: language };
    const result = await saveLoadedTool(env, ownerId, options.receivedAt, saveArgs);
    prepared.push(...toolStep('save_loaded', saveArgs, result));
    if (result.saved === true && 'path' in result) {
      saved.push({ path: result.path, title: result.title });
    }
  } catch (error) {
    logFailure(error, 'decision', 'quick_clip', { url });
    return undefined;
  }

  // 保存の失敗（savedがfalse）もそのまま返信へ回す。伝え方はエージェントのときと同じ指示に従う。
  return replyToPreparedTurn({
    env,
    history: options.history,
    prepared,
    saved,
    receivedAt: options.receivedAt,
  });
}
