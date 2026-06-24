# Hermes Required Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Hermes run automatically or manually, publish a SHA-bound verdict, and formally approve a payment-critical PR only after the repository owner comments `Confirmed` and required checks pass.

**Architecture:** The AI reviewer produces a machine-readable verdict marker bound to the current PR head SHA. A separate privileged Steward workflow reads that marker, validates CI and owner confirmation, and submits the formal GitHub review. Both workflows use the short-lived `GITHUB_TOKEN`; the privileged workflow executes only code checked out from `main`.

**Tech Stack:** GitHub Actions, `actions/github-script`, GitHub REST/GraphQL APIs, Node.js policy module, Node test runner.

---

### Task 1: Extract and test Steward policy

**Files:**
- Create: `scripts/steward-review-policy.cjs`
- Create: `test/steward-review-policy.test.ts`

- [ ] **Step 1: Write failing policy tests**

Cover payment-path classification, owner-only confirmation, SHA-bound Hermes markers, changes-requested rejection, and named required-check validation. The test imports the CommonJS module and asserts:

```ts
assert.equal(policy.touchesPaymentCritical([{ filename: 'src/deposit-sweep.ts' }]), true);
assert.equal(policy.hasOwnerConfirmation([{ user: { login: 'someone' }, body: 'Confirmed' }], 'temisangerrard'), false);
assert.deepEqual(
  policy.findHermesVerdict([
    { body: '<!-- hermes-review {"sha":"abc","verdict":"approve"} -->' },
  ], 'abc'),
  { sha: 'abc', verdict: 'approve' },
);
assert.equal(policy.requiredChecksGreen([
  { name: 'review', conclusion: 'success' },
  { name: 'Verify deployability', conclusion: 'success' },
]), true);
```

- [ ] **Step 2: Verify RED**

Run: `node --experimental-test-module-mocks --import tsx --test test/steward-review-policy.test.ts`

Expected: FAIL because `scripts/steward-review-policy.cjs` does not exist.

- [ ] **Step 3: Implement the policy module**

Export:

```js
module.exports = {
  touchesPaymentCritical,
  hasOwnerConfirmation,
  findHermesVerdict,
  requiredChecksGreen,
};
```

The Hermes marker parser must accept only `approve` or `changes_requested` and must match the current head SHA exactly. Required checks are `review` and `Verify deployability`, both with `success` conclusion.

- [ ] **Step 4: Verify GREEN**

Run the focused test and expect all cases to pass.

- [ ] **Step 5: Commit**

```bash
git add scripts/steward-review-policy.cjs test/steward-review-policy.test.ts
git commit -m "Test Steward review policy"
```

### Task 2: Make Hermes produce a usable review verdict

**Files:**
- Modify: `.github/workflows/pr-reviewer.yml`
- Test: `test/steward-review-policy.test.ts`

- [ ] **Step 1: Add a failing workflow contract test**

Read `.github/workflows/pr-reviewer.yml` and assert that it contains:

```text
workflow_dispatch
pr_number
VERDICT: APPROVE
hermes-review
github.event.pull_request.head.sha
```

- [ ] **Step 2: Verify RED**

Run the focused policy test. Expect failure because the manual trigger and verdict marker are absent.

- [ ] **Step 3: Harden the Hermes workflow**

Add:

```yaml
workflow_dispatch:
  inputs:
    pr_number:
      description: Pull request number to review
      required: true
      type: number
```

Resolve the PR number from either `github.event.pull_request.number` or `inputs.pr_number`. Change the model contract so the first line must be exactly `VERDICT: APPROVE` or `VERDICT: REQUEST_CHANGES`; default to `REQUEST_CHANGES` when parsing fails. Post the review with this marker:

```html
<!-- hermes-review {"sha":"<current-head-sha>","verdict":"approve|changes_requested","run":"<run-url>"} -->
```

Keep the diff explicitly untrusted and cap its size. The workflow posts findings as a comment; it does not submit the formal approval itself.

- [ ] **Step 4: Verify GREEN**

Run the focused test and `git diff --check`.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/pr-reviewer.yml test/steward-review-policy.test.ts
git commit -m "Make Hermes reviews actionable"
```

### Task 3: Make Steward submit the required formal review

**Files:**
- Replace: `.github/workflows/steward-goal-review.yml`
- Test: `test/steward-review-policy.test.ts`

- [ ] **Step 1: Add a failing workflow safety test**

Assert that the workflow:

- runs on `pull_request_target`, `issue_comment`, and `check_suite`;
- checks out `github.event.repository.default_branch`, never the PR head;
- imports `scripts/steward-review-policy.cjs`;
- calls `pulls.createReview` with `event: 'APPROVE'`;
- checks `context.repo.owner` for confirmation;
- has no `continue-on-error` around approval.

- [ ] **Step 2: Verify RED**

Run the focused test. Expect failure against the existing workflow.

- [ ] **Step 3: Implement one idempotent evaluator**

The workflow fetches the PR, files, issue comments, reviews, and check runs for the current head SHA. It then:

1. rejects a missing or `changes_requested` Hermes verdict;
2. rejects stale verdict markers;
3. waits for `review` and `Verify deployability` checks;
4. for payment-critical files, requests confirmation once and accepts it only from `context.repo.owner`;
5. submits `APPROVE` for the current `commit_id` only when every gate passes;
6. skips duplicate approval for the same SHA;
7. optionally enables squash auto-merge after approval.

The workflow checks out only the default branch:

```yaml
- uses: actions/checkout@v4
  with:
    ref: ${{ github.event.repository.default_branch }}
    persist-credentials: false
```

- [ ] **Step 4: Verify GREEN**

Run focused tests and inspect the YAML diff for privileged checkout safety.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/steward-goal-review.yml test/steward-review-policy.test.ts
git commit -m "Require confirmed Hermes approval"
```

### Task 4: Enable and validate repository Actions approvals

**Files:**
- No repository file changes.

- [ ] **Step 1: Run all local verification**

```bash
npm test
npm run typecheck
git diff --check
```

Expected: zero failures.

- [ ] **Step 2: Push and open the workflow PR**

Push `codex/hermes-required-review` and open a draft PR against `main` documenting the permission change and security boundary.

- [ ] **Step 3: Enable the narrow repository setting**

```bash
gh api --method PUT repos/temisangerrard/celo-fx-agent/actions/permissions/workflow \
  -f default_workflow_permissions=read \
  -F can_approve_pull_request_reviews=true
```

Verify the GET endpoint returns `can_approve_pull_request_reviews: true`.

- [ ] **Step 4: Merge the workflow PR without permanently weakening protection**

Because the existing automation cannot approve until this workflow is on `main`, use a one-time repository-owner rule adjustment only if GitHub still blocks this bootstrap PR. Restore the one-review rule immediately after merge and verify it is active.

- [ ] **Step 5: Trigger Hermes for payment-fix PR #49**

```bash
gh workflow run pr-reviewer.yml -f pr_number=49 --ref main
```

Wait for completion and verify the PR contains a current-SHA `hermes-review` marker.

- [ ] **Step 6: Confirm and merge PR #49**

Post `Confirmed` as the repository owner. Wait for Steward to submit a formal approval, verify `reviewDecision` is approved and all required checks pass, then squash-merge PR #49 and verify the production deployment workflow starts.
