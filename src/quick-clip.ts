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

/**
 * Decisionモデルへ渡す本文の長さ。記事の種類も言語も、冒頭で決まる。
 * 紹介元とリンク先を突き合わせる2回目では、投稿側も先頭を切り出して並べる。
 */
const DECISION_INPUT_CHARS = 8_000;
const POST_INPUT_CHARS = 4_000;

/**
 * 紹介ポストのリンク候補を1本ずつbooleanで問う上限。
 * 通常のSNS投稿でこれを超える本数のリンクが並ぶことは稀で、超えるならエージェントへ任せる。
 */
const MAX_TARGET_LINK_QUESTIONS = 20;

/**
 * fetcherの取得元だけで「元記事そのもの」と確定できる種別（ADR 0040）。
 * これらのページはkindをDecisionモデルへ問わず、言語だけを判定する。
 */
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
    'このページが元記事そのものか、別の記事を紹介する投稿か、感想だけか、読み物でないかを判定する。判断の軸は「このページの中身は、どこか1つのリンク先（またはリプライ先にあると明記された元記事）を読めば分かるか」である。',
  criteria: {
    article:
      '元記事。それ自体が独立した記事・読み物（ブログ記事、技術解説、ドキュメント、複数トピックのまとめ記事、X Article、書き手自身の体験・インタビュー・独自調査をまとめた投稿）。参考リンクや出典リンクが多数あっても、あるいはリンクもリプライ誘導も無く他社技術を解説する完結した長文記事であっても、特定の別記事を紹介・誘導するものではなくそれ自体が独立した本文ならこちら。',
    introduction:
      '紹介。SNS投稿で、主題が別の記事・ブログ・発表・スライド等の紹介・共有にあるもの。投稿の長さは関係ない。リンク先の内容を詳しく要約・箇条書きしたり自分の所感を添えた長い投稿、引用元ポストに記事リンクが含まれる投稿、リンクを本文に貼らず「公式はリプ」「URLはリプ」等と元記事が別にあることを明記している投稿もこちら。',
    comment_only:
      '感想だけ。元記事も具体的な知見の本文も無く、別の記事の紹介（引用元の記事リンク含む）でもない、単なる感想・つぶやき・雑談だけの投稿。',
    not_article:
      '読み物でない。ログイン画面、認証壁、同意画面、Bot検証、エラーページ、中身の無い中継ページなど、記事本文が取得できていないページ。',
  },
} as const satisfies DecisionQuestion;

const LANGUAGE_QUESTION = {
  type: 'choice',
  instructions: '本文の地の文が何語で書かれているか。コード、URL、固有名詞の言語では決めない。',
  criteria: { ja: '日本語', en: '英語', other: '日本語でも英語でもない' },
} as const satisfies DecisionQuestion;

const MATCHES_POST_QUESTION = {
  type: 'boolean',
  instructions:
    '[紹介元の投稿]が主題として紹介している記事・資料は、[リンク先のページ]のことか。同じサイトや似た分野の別記事・参考資料・トップページならfalse。',
  criteria: {
    true: '紹介元の投稿が述べている内容・対象は、このリンク先のページそのものである',
    false: '別の記事、単なる参考リンク、サイトトップ、あるいは内容が一致しないページである',
  },
} as const satisfies DecisionQuestion;

/** 質問IDはリンクの並び順。 */
function linkKey(index: number): string {
  return `link_${String(index + 1).padStart(3, '0')}`;
}

function isTargetLinkQuestion(url: string): DecisionQuestion {
  return {
    type: 'boolean',
    instructions: `この投稿が紹介・共有している記事や資料のリンクに「${url}」が含まれるか。記事の一部だけを取り上げて紹介している場合や、複数の記事を並べて紹介している投稿の各リンクもtrue。本文中で補足・比較・出典として触れただけの参考リンクや、引用元SNSポスト自体のURLはfalse。`,
    criteria: {
      true: 'この投稿が紹介・共有している対象の記事・資料のURLである',
      false: '紹介対象の記事ではない（補足や比較のための参考リンク、引用元SNSポストのURL、プロフィール等）',
    },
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

/** booleanの確率はP(true)。閾値以上ならtrue、1-閾値以下ならfalse、その間は「決めない」。 */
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

/**
 * 読み込んだページ1つについて、Decisionモデルに1回だけ聞く。
 * Qiita・Zenn・arXiv・Speaker Deck・ドクセルは取得元だけで元記事と確定するので、言語だけを問う（ADR 0040）。
 *
 * 再試行はしない。失敗したらエージェントへ任せれば済み、待つ理由が無い。
 */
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

  return {
    kind: kind.choice,
    language: language.choice,
  };
}

type TargetLinkOutcome =
  | { status: 'single'; target: string }
  | { status: 'multiple' }
  | { status: 'none' }
  | { status: 'unsure' };

/**
 * 紹介ポスト中の各リンクについて「投稿が紹介している記事か」を1本ずつbooleanで問う（ADR 0040）。
 *
 * yesが1本で残りすべてが明確にnoのときだけ、その1本を採る。
 * yesが2本以上なら複数記事の紹介なのでエージェントへ渡して全部保存させる。
 * 1本でも迷いがあれば決めずにエージェントへ渡す。
 */
async function decideTargetLinks(
  env: Env,
  page: LoadedPage,
  links: string[],
): Promise<TargetLinkOutcome> {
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

  if (yesLinks.length >= 2) return { status: 'multiple' };
  if (hasUnsure) return { status: 'unsure' };
  if (yesLinks.length === 1) return { status: 'single', target: yesLinks[0] as string };
  return { status: 'none' };
}

/**
 * 紹介元の投稿とリンク先の本文を並べ、「投稿の中身はこのリンク先記事についてか」を確かめる（ADR 0040）。
 * 参考リンクを拾い間違えたまま保存する事故を防ぐための2回目の確認。
 * リンク先自体のkind・言語とは別の呼び出しに分けて並列に問う（混ぜると投稿側へ引きずられるため）。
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
 * URLだけが送られたターンを、モデルの往復なしで保存（または非保存の確定）まで進める（ADR 0039、ADR 0040）。
 *
 * 読み込み→判定→（紹介ポストならリンク先を特定して読み込み、投稿との一致を確認）→保存までをコードで回し、
 * 生成モデルを呼ぶのは最後の返信を書く1回だけになる。感想だけ・読み物でないと確信できた場合も
 * 保存せずに返信だけを書かせる。
 *
 * 判断に自信が無いとき、読めなかったとき、紹介先が複数または本文に無いとき、Decisionモデルが失敗したときは
 * 何も返さない。呼び出し側は今までどおりエージェントでターンを回す。ここで書いたものは会話に残らないので、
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

    const decision = await decidePage(env, first);
    let article: Loaded | undefined;
    let language = decision.language;

    if (decision.kind === 'article') {
      article = first;
    } else if (decision.kind === 'introduction') {
      const links = linkCandidates(first.body, [url, first.url]);
      if (links.length === 0) return fallback('target_missing', url);
      if (links.length > MAX_TARGET_LINK_QUESTIONS) return fallback('too_many_links', url);

      const linkOutcome = await decideTargetLinks(env, first, links);
      if (linkOutcome.status !== 'single') return fallback(`target_${linkOutcome.status}`, url);

      const second = await loadContentTool(env, ownerId, { url: linkOutcome.target });
      if (!isLoaded(second)) return fallback('target_load_failed', url);
      prepared.push(...toolStep('load_content', { url: linkOutcome.target }, second));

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
    } else if (decision.kind === 'comment_only' || decision.kind === 'not_article') {
      // 感想だけ・読み物でないと確信できたときは保存せず、生成モデルに返信だけを書かせる。
      article = undefined;
    } else {
      return fallback('kind_unsure', url);
    }

    if (article) {
      // 訳すかどうかは言語で決まる（ADR 0027）。自信の無い言語では保存しない。
      if (!language) return fallback('language_unsure', url);

      const saveArgs = { loaded_ref: article.loaded_ref, body_language: language };
      const result = await saveLoadedTool(env, ownerId, options.receivedAt, saveArgs);
      prepared.push(...toolStep('save_loaded', saveArgs, result));
      if (result.saved === true && 'path' in result) {
        saved.push({ path: result.path, title: result.title });
      }
    }
  } catch (error) {
    logFailure(error, 'decision', 'quick_clip', { url });
    return undefined;
  }

  // 保存の失敗（savedがfalse）や非保存の確定もそのまま返信へ回す。伝え方はエージェントのときと同じ指示に従う。
  return replyToPreparedTurn({
    env,
    history: options.history,
    prepared,
    saved,
    receivedAt: options.receivedAt,
  });
}
