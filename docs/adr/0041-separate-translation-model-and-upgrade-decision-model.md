# ADR 0041: 保存後の翻訳を軽量モデルへ分離し、DecisionモデルをDecision 2へ上げる

- ステータス: Accepted
- 日付: 2026-12-21

## 背景

日本語以外の記事は、保存後に非同期で全文を日本語へ翻訳してGitHubへ書き戻す（[ADR 0027](0027-translate-clips-into-japanese-after-saving.md)）。翻訳は省略も要約もしない方針のため、入力トークンだけでなく単価の高い出力トークンも記事1本ぶん丸ごと発生する。

これまで翻訳は会話・要約と同じ`AI_MODEL`（`gemini-4-neon`）を共用していた。そのため、長めの英語記事や技術ドキュメントを保存した日にトークン費用が急増しやすい構造になっていた。

一方、URLだけのメッセージから保存対象と本文の言語を判定するDecisionモデル（[ADR 0039](0039-decide-the-clip-target-with-a-decision-model.md)、[ADR 0040](0040-classify-clip-targets-by-source-and-link-verification.md)）には、後継の`gemini-decision-2`が提供されている。入力単価（100万入力トークンあたり$0.10、出力0トークン）を変えずに判定精度とレイテンシを改善できる。

## 決定

### 翻訳用のモデル設定を`TRANSLATION_MODEL`として分離する

- `wrangler.jsonc`の`vars`と`Env`に`TRANSLATION_MODEL`を追加し、`gemini-helium`を指定する。
- `src/translate.ts`は`AI_MODEL`ではなく`TRANSLATION_MODEL`を呼び出す。
- 会話・要約・質問応答（`src/chat.ts`）は引き続き`AI_MODEL`（`gemini-4-neon`）を維持し、文脈理解や対話の質を落とさない。

### Decisionモデルを`gemini-decision-2`へ切り替える

- `wrangler.jsonc`の`DECISION_MODEL`を`gemini-decision-1`から`gemini-decision-2`へ変更する。
- 判定ロジックや閾値は現行のままとし、運用上の偏りが見えた場合のみ別途調整する。

## 検討した代替案

- **会話用の`AI_MODEL`ごと`gemini-helium`へ落とす**: 設定は1本のままでコストも最も下がるが、Slackでの要約や記事内容の深掘り会話の質まで下がる。出力トークンが大きく膨らむのは全文翻訳側なので、用途で分ける方が合理的である。
- **保存後の全文翻訳をやめる**: 翻訳コストはゼロになるが、あとから日本語で記事本文を読み返せるようにした[ADR 0027](0027-translate-clips-into-japanese-after-saving.md)の価値を失う。
- **`DECISION_MODEL`を`gemini-decision-1`のまま据え置く**: 変更点は1つ減るが、単価が変わらないにもかかわらず精度・速度の改善を見送ることになる。

## 影響

- モデル設定が`AI_MODEL`（会話・要約）、`TRANSLATION_MODEL`（保存後の全文翻訳）、`DECISION_MODEL`（保存対象の判定）の3変数になる。
- 翻訳の品質は`gemini-helium`に依存する。品質に不満が出た場合も、コード変更なしで`wrangler.jsonc`の`TRANSLATION_MODEL`を差し替えられる。
- `gemini-decision-2`は`noul`確率の範囲が`0〜1`に広がっているため、実運用でフォールバック率や誤判定に偏りが出れば閾値を見直す。
