#!/usr/bin/env bash
set -euo pipefail

ROOT="$(git rev-parse --show-toplevel)"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
BASE="${1:-origin/master}"

errors=0
warnings=0

pass() { printf '[ok]   %s\n' "$1"; }
warn() { printf '[warn] %s\n' "$1"; warnings=$((warnings + 1)); }
fail() { printf '[fail] %s\n' "$1"; errors=$((errors + 1)); }

printf '=== ORC PR preflight (%s vs %s) ===\n' "$BRANCH" "$BASE"

if [[ "$BRANCH" == "master" || "$BRANCH" == "main" || "$BRANCH" == "HEAD" ]]; then
  fail "Current branch is '$BRANCH'. Create a feature branch in an allowed worktree."
else
  pass "Branch '$BRANCH' is not master/main."
fi

COMMON_DIR="$(git rev-parse --git-common-dir)"
if [[ "$COMMON_DIR" != ".git" && "$COMMON_DIR" != "$ROOT/.git" ]]; then
  case "$ROOT" in
    */.orc/worktrees/*|*/.claude/worktrees/*|*/.codex/worktrees/*)
      pass "Worktree path is in an allowed location: $ROOT"
      ;;
    *)
      fail "Worktree path '$ROOT' is outside allowed roots (.orc/worktrees, .claude/worktrees, ~/.codex/worktrees)."
      ;;
  esac
fi

if [[ -n "$(git status --porcelain)" ]]; then
  warn "Working tree has uncommitted changes (pre-push ci:pr requires a clean tree)."
else
  pass "Working tree is clean."
fi

if ! git rev-parse --verify "$BASE" >/dev/null 2>&1; then
  fail "Base ref '$BASE' not found. Run: git fetch origin master"
  exit 1
fi

CHANGED_FILES="$(git diff --name-only "$BASE...HEAD")"
if [[ -z "$CHANGED_FILES" ]]; then
  warn "No committed diff between $BASE and HEAD yet."
fi

EXAMPLES_NAMES=()
for dir in "$ROOT/.examples" "$ROOT/../.examples" "$(dirname "$(cd "$COMMON_DIR/.." && pwd)")/.examples" "$(cd "$COMMON_DIR/.." && pwd)/.examples"; do
  if [[ -d "$dir" ]]; then
    while IFS= read -r entry; do
      case "$entry" in .git|.claude|.codex|.agents) continue ;; esac
      [[ -n "$entry" ]] && EXAMPLES_NAMES+=("$entry")
    done < <(find "$dir" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; 2>/dev/null || true)
  fi
done

if [[ ${#EXAMPLES_NAMES[@]} -gt 0 ]]; then
  UNIQUE_NAMES="$(printf '%s\n' "${EXAMPLES_NAMES[@]}" | sort -u)"
  ADDED_CONTENT="$(git diff --no-ext-diff --unified=0 "$BASE...HEAD" | awk '/^\+/ && !/^\+\+\+/ { print substr($0, 2) }')"
  ADDED_PATHS="$(git diff --name-only --diff-filter=ACMR "$BASE...HEAD")"
  COMMIT_MESSAGES="$(git log "$BASE..HEAD" --format=%B)"
  LEAK_FOUND=0
  shopt -s nocasematch
  while IFS= read -r name; do
    [[ -z "$name" ]] && continue
    if [[ "$ADDED_CONTENT" == *"$name"* || "$ADDED_PATHS" == *"$name"* || "$COMMIT_MESSAGES" == *"$name"* ]]; then
      fail "Added content, paths or commit messages reference a local .examples folder name."
      LEAK_FOUND=1
    fi
  done <<< "$UNIQUE_NAMES"
  shopt -u nocasematch
  if [[ "$LEAK_FOUND" -eq 0 ]]; then
    pass "Zero local .examples reference names found in added content, paths or commit messages."
  fi
fi

API_ROUTES_CHANGED=0
SDK_TYPES_CHANGED=0
WEB_UI_CHANGED=0
NEW_DOC_SCREENS=""
APPROVAL_SCREEN_PATTERN='(^|/)qa-screenshot|screenshot.*\.(png|jpg|jpeg|webp)$'
while IFS= read -r file; do
  # A retired screenshot cannot be an upload or an unreferenced asset.
  if [[ "$file" =~ \.(png|jpg|jpeg|webp|gif|svg)$ && ! -f "$ROOT/$file" ]]; then continue; fi
  case "$file" in
    packages/api/src/routes/*) API_ROUTES_CHANGED=1 ;;
    packages/sdk/src/openapi.gen.ts) SDK_TYPES_CHANGED=1 ;;
    packages/web/src/*) WEB_UI_CHANGED=1 ;;
    docs/public/screens/*)
      NEW_DOC_SCREENS+="$file"$'\n'
      continue
      ;;
  esac
  shopt -s nocasematch
  if [[ "$file" =~ $APPROVAL_SCREEN_PATTERN ]]; then
    fail "Approval screenshot appears committed in branch diff (attach via gh pr comment --attach instead): $file"
  fi
  shopt -u nocasematch
done <<< "$CHANGED_FILES"

if (( API_ROUTES_CHANGED )); then
  if (( SDK_TYPES_CHANGED )); then
    pass "API routes changed and SDK OpenAPI types were updated."
  else
    warn "packages/api/src/routes/ changed without updating packages/sdk/src/openapi.gen.ts (run: bun run sdk:generate)."
  fi
fi

if (( WEB_UI_CHANGED )); then
  warn "Inspect desktop and phone demo screenshots locally and attach directly with gh pr comment --attach without asking. Separate image uploads require approval. Visual signoff is required before merge."
fi

while IFS= read -r img; do
  [[ -n "$img" ]] || continue
  base_img="${img##*/}"
  if ! git -C "$ROOT" grep -F -- "$base_img" -- docs ':!docs/public/screens' >/dev/null 2>&1; then
    fail "Unreferenced docs screenshot '$img' (no docs page links to $base_img)."
  fi
done <<< "$NEW_DOC_SCREENS"

if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node --version | sed 's/^v//')"
  NODE_MAJOR="$(printf '%s' "$NODE_VER" | cut -d. -f1)"
  NODE_MINOR="$(printf '%s' "$NODE_VER" | cut -d. -f2)"
  if (( NODE_MAJOR < 22 || (NODE_MAJOR == 22 && NODE_MINOR < 19) )); then
    warn "node v$NODE_VER on PATH is < 22.19; packages/api/src/__tests__/pi-chat.test.ts requires Node >= 22.19."
  else
    pass "node v$NODE_VER satisfies Pi test requirement (>= 22.19)."
  fi
fi

printf '\n--- ci:pr plan ---\n'
(cd "$ROOT" && bun run ci:pr --plan)

printf '\nSummary: %d error(s), %d warning(s)\n' "$errors" "$warnings"
exit "$errors"
