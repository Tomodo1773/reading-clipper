#!/usr/bin/env bash
# Claude Codeのクラウドセッションで依存を取得し、テストと型検査をすぐ回せるようにする。
# sfwを使わない理由と条件は、CLAUDE.mdの「共通ポリシーの例外」にある。
set -euo pipefail

# 手元のPCでは何もしない。依存の取得は sfw 経由で行う。
if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

# 再開や圧縮のたびに走るので、取得内容を決めるファイルが前回から変わったときだけ入れ直す。
hashes=node_modules/.session-start.sha256
if ! sha256sum --check --status "$hashes" 2>/dev/null; then
  rm -f "$hashes"
  # 標準出力はセッションの文脈へ入るため、ログは標準エラーへ流す。
  CI=true pnpm install --frozen-lockfile >&2
  sha256sum .claude/hooks/session-start.sh package.json pnpm-lock.yaml pnpm-workspace.yaml > "$hashes"
fi
