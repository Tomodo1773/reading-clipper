# reading-clipper

## 完了条件

コードを変えたら、次がそろうまで完了にしない。動きを変えない整理でも同じ。

1. 起動して自分で操作し、依頼どおりに動くのを確かめた。
2. 同じ操作をなぞるテストがあり、処理を壊すと落ちる。画面はブラウザから、それ以外は届くイベントや呼び出しから始めて、表示・保存・送信の結果まで見る。
3. 失敗したとき、利用者に失敗だと分かる。「無い」と「調べられなかった」を混ぜない。
4. 外部サービスの呼び方と設定値は、記憶でなく、公式の資料か本物の応答で確かめた。
5. `sfw pnpm verify` が通った。
6. この会話を見ていない別のAIが、依頼と差分を見比べた。

そろわない条件、人の手が要る作業、本物でまだ試していないことは、PRと最後の返信に書く。

### このリポジトリでは

- 起動: `pnpm dev:local`（http://127.0.0.1:8788/clips）。Slackの返信と定期実行はここでは試せないので、`scripts/local/scenarios.ts` に試す操作を書いて `sfw pnpm test:integration` で動かす。
- テストの手本: Slackは `scripts/local/scenarios.ts` の `clip`、定期実行は `digest`、画面は `e2e/clips.spec.ts`
- 見直しの観点: `lean-code-review` スキル。手元に無ければ、repo-standardsの `skills/lean-code-review/SKILL.md` を読む。
- マージしても本番に入らないもの: `schema.sql`（D1へ手で流す）、Worker Secrets、Queue
- 検査や検証環境のしくみを変えるときは、先に `docs/adr/0042-offline-verification.md` と、repo-standardsの `verification.md` を読む。

## 作業前の確認

作業を始める前に、必ず [`README.md`](README.md) を読み、サービスの目的、機能、構成、制約を確認してください。
設計判断の理由、代替案、その方式で失うものは [`docs/adr/`](docs/adr/) を正本とします。

## リポジトリの前提

- このリポジトリは公開リポジトリです。シークレット、トークン、秘密鍵、実環境固有のドメイン・アカウントID・プロジェクトIDをコミットしないでください。
- Cloudflare、GitHub、Slack、外部APIなどの実値は、環境変数またはGit管理外のローカル設定から渡します。
- README.mdに記載された制約と、関連するADRを実装前に確認してください。
- 依存関係の取得・更新は、Socket Firewall（`sfw`）経由で実行します。lockfileを管理し、CIではlockfileを変更しません。

## モジュール構成

| ファイル | 責務 |
|---|---|
| `src/index.ts` | Slack受付（slack-edge）、Queueへの登録、cronの入口。ここでは積むだけです |
| `src/processor.ts` | Queue consumer。1ジョブの実行とエラーのステージ分類 |
| `src/ai.ts` | モデルのprovider生成と、モデル呼び出しの失敗分類。会話・翻訳・Decisionモデルで共有します |
| `src/chat.ts` | AI SDKでのモデル呼び出し1ターン。保存まで済んだターンに返信だけを書かせる入口も持ちます |
| `src/quick-clip.ts` | URLだけのメッセージを、Decisionモデルの判断で保存まで進める。自信が無ければ何も残さずエージェントへ戻します（ADR 0039、0040） |
| `src/tool-contract.ts` | BotとMCP Edgeで共有するツール名・schema・説明 |
| `src/tools.ts` | 共通ツール処理とAI SDK adapter（読む／保存する／一覧する／探す／消す） |
| `src/core-rpc.ts` / `src/mcp-edge.ts` / `src/web.ts` | Service Binding RPCと2つの公開境界。MCPは`/mcp`だけ、Webは閲覧ページとアイコンを持ちます。境界は受け渡しだけで、画面はCoreが組み立てます（ADR 0036）。Web境界はAccess policyを認証の正本とし、アプリ内で本人を照合しません |
| `src/tool-state.ts` | owner単位のopaque ref。取得した本文はURLごと、クリップはパスごとに固定のrefを持ち、期限は無い（ADR 0038） |
| `src/thread.ts` | Durable Object。スレッド単位の会話履歴の読み書きだけを持ちます |
| `src/fetchers.ts` | URL種別ごとの本文取得（Qiita / Zenn / X / arXiv / Speaker Deck / ドクセル / Firecrawl）。サイト固有の変換ルールもここに置きます |
| `src/html-markdown.ts` | 意味づけの残るHTMLをMarkdownへ戻す共有の変換器。**特定のサイトを知りません**。サイト固有の要素は呼び出し側からルールとして渡します |
| `src/url.ts` | canonical化、種別判定、保存先パスの決定、題名の照合キー |
| `src/github.ts` | GitHub App認証、Code SearchとContents API |
| `src/front-matter.ts` | 保存済みMarkdownのフロントマターをWorkerとバックフィルで共通して読む |
| `src/markdown.ts` | 保存するMarkdownの組み立て |
| `src/translate.ts` | 保存後の翻訳。訳すかどうかの判定、本文の分割、GitHubへの書き戻し。Slackへは何も返しません |
| `src/clip-page.ts` | 閲覧ページの2枚（一覧と本文）のHTMLの組み立て。一覧はD1から2段で、本文はGitHubから都度読んでMarkdownをHTMLにします |
| `src/clips.ts` | D1へのアクセス。読書状態の注釈レイヤーです |
| `src/digest.ts` | 週次ダイジェストの組み立て |
| `src/dismiss.ts` | 片付けのボタンと、押されたあとのSlackメッセージの組み直し。D1へ印を書くのは`src/clips.ts`です |
| `src/errors.ts` | `ClipError` と `ProcessingStage`。失敗をどの段階のものとして扱うかと、Queueでの後始末（会話・翻訳で共通） |
| `src/excerpt.ts` / `src/html.ts` | Worker側とNode側（バックフィル）の両方から呼びます。同じ入力から必ず同じ結果を出す必要があるため、**何もimportしない**制約があります |

## 開発

package managerはpnpmで、versionは `package.json` の `packageManager` で固定しています。CI側に別途versionを書かないでください。

| 目的 | コマンド |
|---|---|
| 依存の取得 | `sfw pnpm install` |
| 型・整形・Lint・設計制約 | `sfw pnpm check`（整形は `sfw pnpm format`） |
| PR前の一括検証 | `sfw pnpm verify`（初回は `sfw pnpm exec playwright install chromium --only-shell`） |
| 外部サービスなしで一覧を確認 | `pnpm dev:local`（127.0.0.1:8788/clips。E2Eと同時起動しない） |
| 結合テスト・ブラウザ | `sfw pnpm test:integration` / `sfw pnpm test:e2e` |
| テスト | `sfw pnpm test` |
| 型検査 | `sfw pnpm typecheck` |
| Worker設定の検証 | `sfw pnpm dry-run`（Bot/Core、MCP Edge、Webの3つ） |
| ローカル起動 | `pnpm dev` |
| AI Gatewayの作成・更新 | `sfw pnpm setup:aigw` |
| D1スキーマの適用 | `pnpm wrangler d1 execute reading-clipper-clips-db --local --file=./schema.sql`（本番は `--remote`） |
| D1のバックフィル | 手順は [`scripts/backfill-clips.ts`](scripts/backfill-clips.ts) の冒頭コメント。GitHubからD1を作り直します |

`pnpm dev` はローカルのsecretを `.dev.vars` から読みます（gitignore済み）。必要なキーは [`src/types.ts`](src/types.ts) の `Env` です。

ローカルの結合検証は `scripts/local/` が担当します（ADR 0042）。外部応答の追加はFake側で行い、本番Workerにテスト専用の分岐を作りません。

D1のスキーマは `wrangler deploy` では適用されません。`schema.sql` を変更したら `--remote` と `--local` の両方へ手で流してください。`pnpm test` は `schema.sql` をそのまま読んでテーブルを作るため、事前準備は要りません。

`schema.sql` は `CREATE TABLE IF NOT EXISTS` の1文だけで構成します。テストが全体を1文として `prepare().run()` へ流すため、2文目を書くとテストが壊れます。既存のテーブルへ列を足すときは、`CREATE TABLE` の定義に列を書いたうえで、`ALTER TABLE` を `--command` で別途手で流してください。

`pnpm typecheck` は `wrangler types` で `worker-configuration.d.ts` を生成してから、スクリプト用（`tsconfig.json`）、Worker用（`src/tsconfig.json`）、テスト用（`test/tsconfig.json`）の3つを検査します。Workersのグローバル型とNodeの型は `fetch` などの定義が衝突するため、意図的に分けています。

`pnpm setup:aigw` には `CLOUDFLARE_ACCOUNT_ID` と、`AI Gateway Read` / `AI Gateway Write` 権限を持つ `CLOUDFLARE_API_TOKEN` が必要です。

依存を追加・更新するとき、共通ポリシーにより公開から7日未満のバージョンは除外されます。`ERR_PNPM_NO_MATURE_MATCHING_VERSION` はこの設定が正しく働いた結果です。設定を緩めて回避せず、7日以上前に公開されたバージョンを指定してください。

`wrangler.jsonc` の `compatibility_date` は、同梱されるworkerdがサポートする日付以下にしてください。超えると `wrangler dev` が起動しませんが、`deploy --dry-run` は通ってしまうためCIでは検出できません。変更したときは `pnpm dev` が起動することまで確認してください。

## 設計判断の記録

README.mdの方針を変更する判断をしたら、[`docs/adr/`](docs/adr/) にADRを追加してください。README.mdには結論と要約だけを書き、根拠・代替案・その方式で失うものはADR側に置きます。連番は既存の最大値+1です。

## インフラ管理

Cloudflareのリソースは `wrangler.jsonc` とWranglerを正本として管理します。OpenTofuは使用しません。判断の根拠と、この方式で失うもの（drift検出など）は [ADR 0001](docs/adr/0001-wrangler-over-opentofu.md) に記録しています。

AI GatewayだけはWranglerにコマンドが無いため、`scripts/setup-ai-gateway.ts` がCloudflare APIを直接呼びます。設定を変えるときは、ダッシュボードではなくこのスクリプトを編集してください。ゲートウェイのIDは `wrangler.jsonc` の `vars.AI_GATEWAY_ID` と一致させる必要があります。

## デプロイ

`wrangler deploy` を手で打ちません。Cloudflare Workers BuildsのGitHub連携が、`main` へのpushで自動デプロイします。Git連携の接続だけはコード化する手段が無く、ダッシュボードでの手動設定です（[ADR 0001](docs/adr/0001-wrangler-over-opentofu.md)）。

`main` へは直接pushできません。branch protectionにより、変更はPull Request経由で、`build` と `agent-docs-sync` のcheckを通してからmergeします。この保護はadminにも適用されます。承認は不要（required approvals: 0）ですが、PRを作る手順は省略できません。

`wrangler.jsonc` に書いてもデプロイでは作られないものがあります。

| 対象 | 作り方 |
|---|---|
| Queue本体、dead letter queue | `pnpm wrangler queues create` |
| D1データベース本体 | `pnpm wrangler d1 create` |
| D1のスキーマ | `schema.sql` を `d1 execute` で手動適用（上の表を参照） |
| Durable Objectのクラス | `wrangler.jsonc` の `migrations` により自動。コマンド不要 |
| Worker Secrets | `pnpm wrangler secret put <NAME>` |

## 共通ポリシーの例外

Cloudflare Workers Builds内の依存取得にはSocket Firewallを使いません。ビルド環境に `sfw` が用意されておらず、導入するには生のpackage managerを使うことになり、かえってポリシーに反するためです。

代わりにlockfileを必須とします。Workers Buildsにはinstall commandの入力欄が無いため、Build variable `SKIP_DEPENDENCY_INSTALL=1` で自動取得を止め、build commandを `pnpm install --frozen-lockfile` にしてlockfileの変更を拒否します。ローカルとGitHub ActionsのCIでは従来どおり `sfw` を経由します。

## 指示ファイルの同期

`AGENTS.md` と `CLAUDE.md` はシンボリックリンクではない別ファイルとして管理します。内容は完全に一致させ、片方を変更したらもう片方も同じ内容に更新してください。

同期は `.githooks/pre-commit` と GitHub Actions のCIで検証します。ローカルでは `git config core.hooksPath .githooks` を設定してください。
