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
import type { ClipSource, Env, SavedClip } from './types';

/**
 * この確率に届かない答えは採らず、今までのエージェントへ任せる（ADR 0039）。
 * Decisionモデルの確率は較正されているので、0.8は「5回に1回は外れうる」の意味になる。
 * 外したときの損（違う記事を保存する）の方が、任せたときの損（数秒とトークン）より重い。
 */
const MIN_CONFIDENCE = 0.8;

/** Decisionモデルへ渡す本文の長さ。種類も言語も冒頭で決まる。 */
const DECISION_INPUT_CHARS = 8_000;
const POST_INPUT_CHARS = 4_000;

/** 紹介ポストのリンク候補を1本ずつbooleanで問う上限。超えたらエージェントへ任せる。 */
const MAX_TARGET_LINK_QUESTIONS = 20;

/** fetcherのsourceだけで元記事と確定できる種別（ADR 0040）。 */
const ALWAYS_ARTICLE_SOURCES = new Set<ClipSource>([
  'qiita',
  'zenn',
  'arxiv',
  'speakerdeck',
  'docswell',
]);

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
  instructions:
    'このページの中身は、どこか1つのリンク先（または元記事）を読めば分かるかという軸で4つに分類する。',
  criteria: {
    article:
      '元記事。ブログ、解説、ドキュメント、まとめ記事、書き手自身のオリジナル記事など、それ自体が独立した読み物。参考リンクが多くても、特定の別記事の要約・紹介でなければこちら。',
    introduction:
      '紹介。別の記事・発表・資料の内容を紹介・要約・共有するSNS投稿。文字数の長さや所感の有無は関係なく、本命の中身がリンク先や別の元記事にあるならこちら。',
    comment_only:
      '感想だけ。元記事も中身のある本文も無く、別の記事の紹介でもない単なる感想やつぶやき。',
    not_article:
      '読み物でない。ログイン画面、同意画面、Bot検証、エラーページ、中身の無い中継ページ。',
  },
} as const satisfies DecisionQuestion;

const LANGUAGE_QUESTION = {
  type: 'choice',
  instructions: '本文の地の文が何語で書かれているか。コード、URL、固有名詞の言語では決めない。',
  criteria: { ja: '日本語', en: '英語', other: '日本語でも英語でもない' },
} as const satisfies DecisionQuestion;

const MATCHES_POST_QUESTION = {
  type: 'boolean',
  instructions: '[紹介元の投稿]が主題として紹介している記事・資料は、[リンク先のページ]のことか。',
  criteria: {
    true: '投稿が紹介・要約している対象はこのページそのものである',
    false: '同じサイトや似た分野の別記事、参考資料、トップページなど別のページである',
  },
} as const satisfies DecisionQuestion;

function linkKey(index: number): string {
  return `link_${String(index + 1).padStart(3, '0')}`;
}

function isTargetLinkQuestion(url: string): DecisionQuestion {
  return {
    type: 'boolean',
    instructions: `この投稿が紹介・共有している記事や資料として「${url}」を読むべきか。`,
    criteria: {
      true: '投稿が紹介している本命の記事・資料（複数紹介ならその1つ、引用先自体が元記事ならそのURL）',
      false: '補足や比較のための参考リンク、プロフィール、または本命の記事リンクが別にあるときの付随リンク',
    },
  };
}

function confidentChoice(
  answer: DecisionAnswer<DecisionQuestion> | undefined,
): { choice?: string; probability?: number } {
  if (answer?.type !== 'choice') return {};
  const probability = answer.probabilities?.[answer.choice];
  if (probability === undefined) return {};
  return probability >= MIN_CONFIDENCE ? { choice: answer.choice, probability } : { probability };
}

/** booleanの確率はP(true)。閾値以上をtrue、1-閾値以下をfalse、その間を未確定とする。 */
function confidentBoolean(
  answer: DecisionAnswer<DecisionQuestion> | undefined,
): { value?: boolean; probability?: number } {
  if (answer?.type !== 'boolean') return {};
  const { probability } = answer;
  if (probability >= MIN_CONFIDENCE) return { value: true, probability };
  if (probability <= 1 - MIN_CONFIDENCE) return { value: false, probability };
  return { probability };
}

interface PageDecision {
  kind?: string;
  language?: string;
}

interface LoadedPage {
  url: string;
  title: string;
  source: ClipSource;
  body: string;
}

function formatPage(page: LoadedPage, limit = DECISION_INPUT_CHARS): string {
  return [
    `タイトル: ${page.title}`,
    `URL: ${page.url}`,
    `取得元: ${page.source}`,
    '',
    page.body.slice(0, limit),
  ].join('\n');
}

/** 再試行はしない。失敗したらエージェントへ任せれば済み、待つ理由が無い。 */
async function decidePage(env: Env, page: LoadedPage): Promise<PageDecision> {
  const alwaysArticle = ALWAYS_ARTICLE_SOURCES.has(page.source);
  const questions: Record<string, DecisionQuestion> = {
    language: LANGUAGE_QUESTION,
    ...(alwaysArticle ? {} : { kind: KIND_QUESTION }),
  };

  const result = await decide({
    model: createProvider(env).decisionModel(env.DECISION_MODEL),
    state: formatPage(page),
    questions,
    maxRetries: 0,
  });

  const kind = alwaysArticle ? { choice: 'article' } : confidentChoice(result.answers.kind);
  const language = confidentChoice(result.answers.language);

  // 閾値の妥当性は、実際の確率を見ないと詰められない。採否にかかわらず残す。
  console.log(
    JSON.stringify({
      decision: 'page',
      url: page.url,
      source: page.source,
      kind: alwaysArticle ? 'source_article' : result.answers.kind,
      language: result.answers.language,
    }),
  );

  return { kind: kind.choice, language: language.choice };
}

/** 複数紹介や参考リンクの混在を扱うため、リンクごとにbooleanで問う（ADR 0040）。 */
async function decideTargetLink(
  env: Env,
  page: LoadedPage,
  links: string[],
): Promise<{ target: string } | { reason: string }> {
  const questions: Record<string, DecisionQuestion> = Object.fromEntries(
    links.map((url, index) => [linkKey(index), isTargetLinkQuestion(url)]),
  );

  const result = await decide({
    model: createProvider(env).decisionModel(env.DECISION_MODEL),
    state: formatPage(page),
    questions,
    maxRetries: 0,
  });

  const yesLinks: string[] = [];
  let hasUnsure = false;
  const probabilities: Record<string, number | undefined> = {};

  links.forEach((url, index) => {
    const answer = confidentBoolean(result.answers[linkKey(index)]);
    probabilities[url] = answer.probability;
    if (answer.value === true) yesLinks.push(url);
    else if (answer.value === undefined) hasUnsure = true;
  });

  console.log(
    JSON.stringify({
      decision: 'links',
      url: page.url,
      yesCount: yesLinks.length,
      hasUnsure,
      probabilities,
    }),
  );

  if (yesLinks.length >= 2) return { reason: 'target_multiple' };
  if (hasUnsure) return { reason: 'target_unsure' };
  if (yesLinks.length === 1) return { target: yesLinks[0] as string };
  return { reason: 'target_none' };
}

/**
 * リンク先が投稿の紹介対象と一致するかを確かめる（ADR 0040）。
 * リンク先自体のkind判定とは別の呼び出しへ分ける（同じ入力へ混ぜるとkindが投稿側へ引きずられる）。
 */
async function decideMatchesPost(
  env: Env,
  post: LoadedPage,
  article: LoadedPage,
): Promise<boolean | undefined> {
  const state = [
    '[紹介元の投稿]',
    formatPage(post, POST_INPUT_CHARS),
    '',
    '[リンク先のページ]',
    formatPage(article, DECISION_INPUT_CHARS),
  ].join('\n');

  const result = await decide({
    model: createProvider(env).decisionModel(env.DECISION_MODEL),
    state,
    questions: { matches_post: MATCHES_POST_QUESTION },
    maxRetries: 0,
  });

  const matched = confidentBoolean(result.answers.matches_post);
  console.log(
    JSON.stringify({
      decision: 'match',
      postUrl: post.url,
      articleUrl: article.url,
      matchesPost: matched.value,
      probability: matched.probability,
    }),
  );

  return matched.value;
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
 * URLだけのターンを、Decisionモデルで保存まで進めて生成モデルは返信の1回だけ呼ぶ（ADR 0039、0040）。
 * 保存まで確定できなければ何も返さず、会話履歴を汚さずにエージェントへ任せる。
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

    const decision = await decidePage(env, first);
    let article = first;
    let language = decision.language;

    if (decision.kind === 'introduction') {
      const links = linkCandidates(first.body, [url, first.url]);
      if (links.length === 0) return fallback('target_missing', url);
      if (links.length > MAX_TARGET_LINK_QUESTIONS) return fallback('too_many_links', url);

      const picked = await decideTargetLink(env, first, links);
      if ('reason' in picked) return fallback(picked.reason, url);

      const second = await loadContentTool(env, ownerId, { url: picked.target });
      if (!isLoaded(second)) return fallback('target_load_failed', url);
      if (second.url === first.url) return fallback('target_same_url', url);
      prepared.push(...toolStep('load_content', { url: picked.target }, second));

      const [again, matched] = await Promise.all([
        decidePage(env, second),
        decideMatchesPost(env, first, second),
      ]);
      if (matched !== true) {
        return fallback(matched === false ? 'target_mismatch' : 'target_match_unsure', url);
      }
      if (again.kind !== 'article') return fallback('target_not_article', url);
      article = second;
      language = again.language;
    } else if (decision.kind !== 'article') {
      // 感想だけ・読み物でない場合もエージェントへ渡す（保存せずtoolChoice:noneで返すと検索等を呼ぼうとして落ちうる）。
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
