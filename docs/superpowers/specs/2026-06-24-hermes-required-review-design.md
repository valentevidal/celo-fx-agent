# Hermes Required Review Design

## Goal

Allow a solo maintainer to keep the repository rule requiring one approving review while using Hermes as the independent reviewer. Payment-critical pull requests still require the maintainer to comment `Confirmed` before Hermes can approve. The repository owner must not approve their own pull request or disable branch protection for routine merges.

## Current Failure

The repository already has two relevant workflows:

- `AI PR Reviewer` generates a review and posts it as an issue comment.
- `Steward OS Goal Review` can call the pull-request review API after a maintainer confirmation.

Neither currently satisfies branch protection. A comment is not an approving review, and the repository Actions setting reports:

```text
default_workflow_permissions: read
can_approve_pull_request_reviews: false
```

GitHub therefore rejects the workflow's attempt to submit `APPROVE`, and the rule continues to require a reviewer with write access.

## Chosen Approach

Use the existing GitHub Actions identity and short-lived `GITHUB_TOKEN`. Do not introduce a personal access token, dedicated bot account, or GitHub App in this iteration.

Enable `can_approve_pull_request_reviews` at repository level. Keep workflow permissions narrowly scoped in YAML:

- `contents: read`
- `pull-requests: write`
- `issues: write`

The approval workflow must not check out or execute pull-request code. This prevents an untrusted PR from using a privileged approval workflow to extract credentials or approve itself.

## Review Flow

### Non-payment changes

1. Hermes reviews the current pull-request head SHA.
2. Required CI checks pass.
3. Hermes submits a formal approving review.
4. GitHub branch protection permits squash merge.

### Payment-critical changes

1. Hermes identifies payment-critical files using the existing path list.
2. Hermes reviews the current pull-request head SHA and posts its findings.
3. Required CI checks pass.
4. Steward posts a confirmation request.
5. The repository owner comments `Confirmed` or `LGTM`.
6. Steward verifies the confirming comment's author is the repository owner, the AI review applies to the current head SHA, and required checks remain green.
7. Steward submits a formal `APPROVE` review for that exact head SHA.
8. GitHub branch protection permits squash merge.

Any new commit invalidates the prior review state and requires a new AI review and confirmation.

## Review Record

Hermes review comments must include a machine-readable marker containing:

- current head SHA;
- verdict: `approve` or `changes_requested`;
- workflow run URL.

Steward may approve only when the latest marker matches the current head SHA and has verdict `approve`. A successful workflow run alone is insufficient because the AI may have found blocking issues.

## Failure Handling

- Missing or failed AI review: do not approve; post the blocking reason.
- AI verdict `changes_requested`: do not approve.
- Missing maintainer confirmation on payment-critical changes: do not approve.
- Confirmation from any identity other than the repository owner: ignore it.
- Required check pending or failed: do not approve; reevaluate after checks complete.
- Pull request head changes after review or confirmation: require a fresh review and confirmation.
- GitHub API rejects approval: fail the workflow visibly instead of converting the error to a passing comment-only result.

## Repository Configuration

Keep the existing branch rule requiring one approval. Change only the Actions approval capability:

```json
{
  "default_workflow_permissions": "read",
  "can_approve_pull_request_reviews": true
}
```

Do not remove required reviews, add an administrator bypass, or store a long-lived token.

## Testing

Automated workflow tests or fixture-driven scripts must cover:

- payment-path classification;
- owner confirmation accepted;
- non-owner confirmation rejected;
- stale SHA marker rejected;
- `changes_requested` verdict rejected;
- missing or failing required check rejected;
- green current-SHA review plus owner confirmation permits formal approval.

The implementation is complete only after a test pull request receives a formal `github-actions[bot]` approval that satisfies the existing one-review branch rule.

## Rollout

1. Add the workflow regression tests and harden the workflow logic.
2. Enable the repository Actions approval capability.
3. Re-run Steward on the blocked payment-fix pull request.
4. Comment `Confirmed` as repository owner.
5. Verify GitHub records a formal approval and the branch rule becomes satisfied.
6. Squash-merge the payment fix.

If GitHub does not count the Actions identity as a write-capable reviewer after the setting change, stop and move to the dedicated GitHub App design rather than weakening branch protection.
