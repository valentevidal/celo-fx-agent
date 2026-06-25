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
const AUTOFIX_MARKER = /<!--\s*steward-autofix\s+(\{[^]*?\})\s*-->/g;
const MAX_AUTO_FIX_ATTEMPTS = 3;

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

function parseAutoFixMarkers(comments) {
  const markers = [];
  for (const comment of comments) {
    if (comment?.user?.login !== 'github-actions[bot]') continue;
    const body = comment?.body || '';
    for (const match of body.matchAll(AUTOFIX_MARKER)) {
      try {
        markers.push(JSON.parse(match[1]));
      } catch {
        // Ignore malformed markers. They never count as an attempt.
      }
    }
  }
  return markers;
}

function countAutoFixAttempts(comments) {
  return parseAutoFixMarkers(comments).length;
}

function hasAutoFixed(comments, headSha) {
  return parseAutoFixMarkers(comments).some((marker) => marker.sha === headSha);
}

module.exports = {
  PAYMENT_PATHS,
  REQUIRED_CHECKS,
  MAX_AUTO_FIX_ATTEMPTS,
  touchesPaymentCritical,
  hasOwnerConfirmation,
  findHermesVerdict,
  requiredChecksGreen,
  countAutoFixAttempts,
  hasAutoFixed,
};
