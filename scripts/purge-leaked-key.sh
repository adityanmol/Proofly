#!/usr/bin/env bash
# Remove a leaked secret from EVERY commit of a GitHub repo and force-push the rewrite.
# Use for C1: the Mailgun key committed to TriggerMail/Proofly .env.example (commit 704b940).
#
# ORDER MATTERS: revoke/rotate the key in Mailgun FIRST. Purging history does not un-leak it.
#
# Usage:  bash scripts/purge-leaked-key.sh TriggerMail/Proofly
#   You will be asked to paste the leaked value (hidden). It is never written to disk
#   except as a temporary replacement rule that is deleted on exit.
# Needs: git, python3, pip (installs git-filter-repo locally), push rights + admin to
#        temporarily allow force-push on protected branches.
set -euo pipefail
REPO="${1:?usage: purge-leaked-key.sh OWNER/REPO}"
WORK="$(mktemp -d)"; RULES="$WORK/replacements.txt"
trap 'rm -rf "$WORK"' EXIT
command -v git-filter-repo >/dev/null 2>&1 || python3 -m pip install --user git-filter-repo >/dev/null
export PATH="$HOME/.local/bin:$PATH"

read -rsp "Paste the leaked secret value (hidden): " LEAK; echo
[ ${#LEAK} -ge 16 ] || { echo "Value looks too short. Aborting."; exit 1; }
printf '%s==>REMOVED-ROTATED-SECRET\n' "$LEAK" > "$RULES"; unset LEAK

git clone --mirror "https://github.com/${REPO}.git" "$WORK/repo.git"
cd "$WORK/repo.git"
git filter-repo --replace-text "$RULES" --force
# Also make sure .env.example only ever holds placeholders from here on.
echo "Rewritten. Branches:"; git for-each-ref --format='  %(refname)' refs/heads
read -rp "Force-push the rewritten history to github.com/${REPO}? Type YES: " OK
[ "$OK" = "YES" ] || { echo "Not pushed."; exit 0; }
git push --mirror --force "https://github.com/${REPO}.git"
cat <<MSG
Done. Next:
  1. Ask every collaborator to re-clone (old clones still contain the key).
  2. Delete any forks, and open a GitHub Support ticket to purge cached views of commit 704b940
     and any pull requests that show it.
  3. In Mailgun, confirm the old key is revoked and review API/Inspect usage since 2026-10-27.
MSG
