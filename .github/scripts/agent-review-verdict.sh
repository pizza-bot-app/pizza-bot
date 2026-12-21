#!/usr/bin/env bash
# Turns the agent review's structured output (RESULT, plus FOLLOW_UP when the
# reviewer was sent back for files it left out) into the merge gate.
#   prompt     prints the reviewer's prompt, with the files the gate will require
#   follow-up  prints a prompt for the files a ship verdict left out, if any
#   enforce    fails on block, on no verdict, or on a ship that skipped a changed file
#   post       keeps one verdict comment on the pull request (GATE = enforce's outcome)
#   await-label  sets a fork commit's agent-review to blocked until a maintainer labels it
#   check-run    reports the labeled review's verdict on that same check run
set -eo pipefail

: "${GITHUB_REPOSITORY:?}" "${PR:?}" "${RUNNER_TEMP:?}"
prompts="$(dirname "${BASH_SOURCE[0]}")/../prompts"
# A follow-up covers only the files the first answer left out, so the two add up.
if [ -n "${FOLLOW_UP:-}" ]; then
  RESULT=$(jq -cn --argjson a "$RESULT" --argjson b "$FOLLOW_UP" '$b + {
    summary: ($a.summary + "\n\n" + $b.summary),
    files_reviewed: ($a.files_reviewed + $b.files_reviewed)}')
fi
verdict=$(jq -r '.verdict // empty' <<<"${RESULT:-}" 2>/dev/null || true)
summary=$(jq -r '.summary // empty' <<<"${RESULT:-}" 2>/dev/null || true)
not_reviewed="$RUNNER_TEMP/not-reviewed.md"

# The one definition of what a review must cover: the prompt and the gate share it.
required_files() {
  gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$PR/files" --jq '.[] | select(.status != "removed") | .filename' \
    | { grep -vE '(\.test\.[cm]?[jt]sx?|\.snap|(^|/)package-lock\.json|\.(png|jpe?g|gif|webp|ico))$' || true; } | sort -u
}

missing_files() {
  local required
  # Callers use $(missing_files), where bash turns `set -e` off.
  required=$(required_files) || return 1
  comm -23 <(printf '%s\n' "$required") <(jq -r '.files_reviewed[]?' <<<"$RESULT" | sort -u) | sed '/^$/d'
}

prompt() {
  local required
  required=$(required_files)
  sed "s|{{PR}}|$GITHUB_REPOSITORY/pull/$PR|g" "$prompts/agent-review.md"
  printf '\nFiles to review:\n\n%s\n' "${required:-(none: only tests, snapshots, lockfiles, and images changed)}"
}

follow_up() {
  local missing
  if [ "$verdict" != ship ]; then return; fi
  missing=$(missing_files)
  if [ -z "$missing" ]; then return; fi
  cat "$prompts/agent-review-follow-up.md"
  printf '\n%s\n' "$missing"
}

enforce() {
  echo "### Agent review: ${verdict:-no verdict}" >> "$GITHUB_STEP_SUMMARY"
  echo "$summary" >> "$GITHUB_STEP_SUMMARY"
  case "$verdict" in
    ship) ;;
    block) echo "::error::Agent review blocked: $summary" && exit 1 ;;
    *) echo "::error::Agent review returned no verdict" && exit 1 ;;
  esac
  # "The whole diff was reviewed" is the model's claim; hold it to the pull
  # request's actual file list.
  local missing
  missing=$(missing_files)
  if [ -n "$missing" ]; then
    { echo; echo "Not reviewed:"; sed 's/^/- /' <<<"$missing"; } \
      | tee "$not_reviewed" >> "$GITHUB_STEP_SUMMARY"
    echo "::error::Agent review returned ship without reviewing: $(paste -sd, - <<<"$missing")"
    exit 1
  fi
  echo "Agent review: ship"
}

body() {
  printf '%s\n' "${summary:-The review ended without a verdict.}"
  if [ -f "$not_reviewed" ]; then cat "$not_reviewed"; fi
}

# "blocked" is for a review that found something; a gate that failed for any
# other reason says the review is incomplete.
status() {
  if [ "$GATE" = success ]; then echo passed
  elif [ "$verdict" = block ]; then echo blocked
  else echo incomplete; fi
}

post() {
  local marker='<!-- agent-review -->' comments id
  {
    echo "$marker"
    echo "## Agent review: $(status)"
    echo
    body
    echo
    echo "Commit $HEAD_SHA, [workflow run]($RUN_URL)"
  } > "$RUNNER_TEMP/verdict.md"
  comments="repos/$GITHUB_REPOSITORY/issues"
  id=$(gh api --paginate "$comments/$PR/comments" \
    --jq ".[] | select(.user.login == \"github-actions[bot]\" and (.body | startswith(\"$marker\"))) | .id" \
    | head -n 1)
  if [ -n "$id" ]; then
    gh api --method PATCH "$comments/comments/$id" -F body=@"$RUNNER_TEMP/verdict.md" --silent
  else
    gh api --method POST "$comments/$PR/comments" -F body=@"$RUNNER_TEMP/verdict.md" --silent
  fi
}

# Branch protection fails the check if any agent-review run on the commit
# failed, so a fork commit gets exactly one, found by its external_id and
# updated in place.
upsert_check_run() {
  local conclusion=$1 title=$2 summary=$3 id
  id=$(gh api "repos/$GITHUB_REPOSITORY/commits/$HEAD_SHA/check-runs?check_name=agent-review&filter=all" \
    --jq '[.check_runs[] | select(.external_id == "agent-review-fork")][0].id // empty')
  jq -n --arg sha "$HEAD_SHA" --arg c "$conclusion" --arg t "$title" --arg s "$summary" --arg url "$RUN_URL" \
    '{name: "agent-review", head_sha: $sha, external_id: "agent-review-fork", status: "completed",
      conclusion: $c, details_url: $url, output: {title: $t, summary: $s}}' \
    | if [ -n "$id" ]; then
        jq 'del(.head_sha)' | gh api --method PATCH "repos/$GITHUB_REPOSITORY/check-runs/$id" --input - --silent
      else
        gh api --method POST "repos/$GITHUB_REPOSITORY/check-runs" --input - --silent
      fi
}

await_label() {
  upsert_check_run action_required "Waiting for the safe-to-review label" \
    "A maintainer reviews a fork's pull request by reading the diff and adding the safe-to-review label, which runs the agent review on this commit."
}

check_run() {
  local conclusion=failure
  if [ "$GATE" = success ]; then conclusion=success; fi
  upsert_check_run "$conclusion" "Agent review $(status)" "$(body)"
}

case "${1:-}" in
  prompt) prompt ;;
  follow-up) follow_up ;;
  enforce) enforce ;;
  post) post ;;
  await-label) await_label ;;
  check-run) check_run ;;
  *) echo "usage: $0 prompt|follow-up|enforce|post|await-label|check-run" >&2 && exit 2 ;;
esac
