'use strict';

const PAYMENT_PATHS = [
  'src/recovery.ts',
  'src/deposit-sweep.ts',
  'src/payment-scan.ts',
  'src/scanner.ts',
  'src/payout.ts',
  'src/payment-contract.ts',
  'src/deposit-address.ts',
  'src/deposit-policy.ts',
  'src/payment-address.ts',
  'src/index.ts',
  'src/chains.ts',
  'src/config.ts',
  'src/corridors.ts',
  'src/settlement-asset.ts',
  'src/state.ts',
  'src/fx.ts',
  'src/bot/payment-flow.ts',
  'src/bot/claim.ts',
  'src/bot/payout.ts',
  'src/http/switch-webhook.ts',
  'src/http/moonpay-routes.ts',
  'contracts/',
  'supabase/migrations/',
];

const REQUIRED_CHECKS = ['review', 'Verify deployability'];
const HERMES_MARKER = /<!--\s*hermes-review\s+(\{[^]*?\})\s*-->/g;

function touchesPaymentCritical(files) {
  return files.some(({ filename = '' }) =>
    PAYMENT_PATHS.some((path) => filename.startsWith(path)),
  );
}

function hasOwnerConfirmation(comments, repositoryOwner, after) {
  const afterTime = after ? Date.parse(after) : undefined;
  return comments.some((comment) =>
    comment?.user?.login === repositoryOwner &&
    /\b(confirmed|lgtm)\b/i.test(comment?.body || '') &&
    (afterTime === undefined || Date.parse(comment?.created_at || '') > afterTime),
  );
}

function findHermesVerdict(comments, headSha) {
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    if (comments[index]?.user?.login !== 'github-actions[bot]') continue;
    const body = comments[index]?.body || '';
    const matches = [...body.matchAll(HERMES_MARKER)];
    for (let markerIndex = matches.length - 1; markerIndex >= 0; markerIndex -= 1) {
      try {
        const marker = JSON.parse(matches[markerIndex][1]);
        if (
          marker.sha === headSha &&
          (marker.verdict === 'approve' || marker.verdict === 'changes_requested')
        ) {
          return {
            sha: marker.sha,
            verdict: marker.verdict,
            createdAt: comments[index]?.created_at,
          };
        }
      } catch {
        // Ignore malformed external comments. They never grant approval.
      }
    }
  }
  return undefined;
}

function requiredChecksGreen(checkRuns) {
  return REQUIRED_CHECKS.every((name) =>
    checkRuns.find((check) => check.name === name)?.conclusion === 'success',
  );
}

module.exports = {
  PAYMENT_PATHS,
  REQUIRED_CHECKS,
  touchesPaymentCritical,
  hasOwnerConfirmation,
  findHermesVerdict,
  requiredChecksGreen,
};
