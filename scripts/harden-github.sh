#!/usr/bin/env bash
# Branch protection + secret scanning for the Proofly repo (C3, C1 prevention).
# Usage: bash scripts/harden-github.sh OWNER/REPO   (needs repo admin; gh CLI logged in)
set -euo pipefail
REPO="${1:?usage: harden-github.sh OWNER/REPO}"

# Secret scanning + push protection (public repos, or private with GitHub Advanced Security).
gh api -X PATCH "repos/$REPO" --input - <<JSON || echo "WARN: secret scanning needs GitHub Advanced Security on private repos"
{"security_and_analysis":{"secret_scanning":{"status":"enabled"},"secret_scanning_push_protection":{"status":"enabled"}},
 "delete_branch_on_merge": true, "allow_merge_commit": false, "allow_rebase_merge": false, "allow_squash_merge": true}
JSON

for BR in main pre-prod; do
  gh api -X PUT "repos/$REPO/branches/$BR/protection" --input - <<JSON
{
  "required_status_checks": {"strict": true, "contexts": ["secrets-scan", "test"]},
  "enforce_admins": true,
  "required_pull_request_reviews": {"required_approving_review_count": 1, "require_code_owner_reviews": true, "dismiss_stale_reviews": true, "require_last_push_approval": true},
  "restrictions": null,
  "required_signatures": false,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_linear_history": true,
  "required_conversation_resolution": true
}
JSON
  gh api -X POST "repos/$REPO/branches/$BR/protection/required_signatures" >/dev/null || true
  echo "Protected $BR"
done
echo "Note: 'require_last_push_approval' + 1 approval means nobody can merge their own change alone."
echo "Add a second CODEOWNER from Bluecore/InsiderOne engineering or security."
