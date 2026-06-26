import { type Claim, type ClaimStatus, type PayoutMethod } from './state';

type Role = 'sender' | 'receiver' | 'both';

export interface AdminUserSummary {
  id: string;
  role: Role;
  label: string;
  senderChatId?: number;
  receiverKey?: string;
  firstSeenAt: number;
  lastActivityAt: number;
  /** Claims that were actually paid for at least once — excludes quotes the
   * sender abandoned (status 'pending') or that timed out unpaid ('expired'). */
  totalTransfers: number;
  /** Sum of amountUsd for totalTransfers only — never counts money that didn't move. */
  totalVolumeUsd: number;
  settledTransfers: number;
  pendingTransfers: number;
  /** Quotes created but never paid for (status 'pending' or 'expired') — tracked
   * separately so they don't inflate totalTransfers/totalVolumeUsd. */
  unpaidOrders: number;
  countries: string[];
  payoutMethods: PayoutMethod[];
  statusCounts: Record<ClaimStatus, number>;
}

export interface AdminEscrowBalance {
  chainId: string;
  chainName: string;
  token: string;
  balanceUsd: number;
  balanceUnits: string;
  status: 'ok' | 'unavailable';
  error?: string;
}

export interface AdminEscrowRail extends AdminEscrowBalance {
  /** Open receiver claims + refundable payments on this exact chain+token. */
  obligationsUsd: number;
  /** balanceUsd - obligationsUsd, NOT clamped to zero. Negative means this
   * specific rail can't cover what it owes right now even if other
   * chains/tokens look fine in aggregate — that's the failure mode a global
   * total hides. */
  netUsd: number;
}

export interface AdminReconciliationData {
  generatedClaimCodes: number;
  missingGeneratedClaimCodes: string[];
  openReceiverClaimsUsd: number;
  refundablePaymentsUsd: number;
  openObligationsUsd: number;
  escrowBalanceUsd: number;
  /** Aggregate balance minus obligations across ALL chains/tokens. Can be
   * negative; do not clamp — a per-rail shortfall must stay visible even
   * when other rails have a surplus. See `balances` for the per-rail view. */
  unmatchedEscrowUsd: number;
  receiverClaimCodes: string[];
  refundablePaymentCodes: string[];
  balances: AdminEscrowRail[];
}

export interface AdminDashboardData {
  generatedAt: number;
  totalClaims: number;
  /** Claims still 'pending' or already 'expired' — created but never paid for. */
  unpaidOrders: number;
  stats: {
    totalUsers: number;
    totalSenders: number;
    totalReceivers: number;
    activeUsers7d: number;
    newUsersToday: number;
  };
  reconciliation: AdminReconciliationData;
  users: AdminUserSummary[];
}

const ALL_STATUSES: ClaimStatus[] = ['pending', 'funded', 'bridging', 'delivering', 'claimed', 'paying', 'settled', 'expired', 'refund_pending', 'refunding', 'refunded'];

function blankStatusCounts(): Record<ClaimStatus, number> {
  return {
    pending: 0,
    funded: 0,
    bridging: 0,
    delivering: 0,
    claimed: 0,
    paying: 0,
    settled: 0,
    expired: 0,
    refund_pending: 0,
    refunding: 0,
    refunded: 0,
  };
}

function mergeRole(current: Role, next: Role): Role {
  if (current === next) return current;
  return 'both';
}

function pushUnique(target: string[], value: string): void {
  if (!value) return;
  if (!target.includes(value)) target.push(value);
}

function pushUniqueMethod(target: PayoutMethod[], value?: PayoutMethod): void {
  if (!value) return;
  if (!target.includes(value)) target.push(value);
}

function shortWalletLabel(address: string): string {
  if (address.length <= 14) return address;
  return `${address.slice(0, 8)}...${address.slice(-4)}`;
}

function resolveReceiver(claim: Claim): { key: string; label: string; method: PayoutMethod } | undefined {
  const method = claim.payoutMethod;
  if (!method) return undefined;

  const details = claim.payoutDetails || {};
  if (method === 'wallet') {
    const address = (details.address || details.raw || '').trim();
    if (!address) return { key: `receiver:wallet:${claim.code}`, label: 'Wallet recipient', method };
    return {
      key: `receiver:wallet:${address.toLowerCase()}`,
      label: `Wallet ${shortWalletLabel(address)}`,
      method,
    };
  }

  if (method === 'bank') {
    const accountNumber = String(details.accountNumber || '').replace(/\D/g, '');
    const accountName = String(details.accountName || '').trim();
    const masked = accountNumber ? `****${accountNumber.slice(-4)}` : 'unverified';
    return {
      key: `receiver:bank:${claim.country}:${accountNumber || claim.code}`,
      label: accountName ? `${accountName} (${masked})` : `Bank recipient (${masked})`,
      method,
    };
  }

  if (method === 'mobile_money') {
    const phone = String(details.phoneNumber || details.raw || '').replace(/\s/g, '');
    return {
      key: `receiver:mobile_money:${phone || claim.code}`,
      label: phone ? `Mobile money ${phone}` : 'Mobile money recipient',
      method,
    };
  }

  return {
    key: `receiver:card:${claim.code}`,
    label: 'Card recipient',
    method,
  };
}

/** A claim only represents real money once it leaves 'pending'. 'expired'
 * means it timed out without ever being paid — also not real money. */
function wasEverFunded(claim: Claim): boolean {
  return claim.status !== 'pending' && claim.status !== 'expired';
}

function applyClaim(summary: AdminUserSummary, claim: Claim): void {
  summary.firstSeenAt = Math.min(summary.firstSeenAt, claim.createdAt);
  summary.lastActivityAt = Math.max(summary.lastActivityAt, claim.createdAt);
  summary.statusCounts[claim.status] += 1;
  if (wasEverFunded(claim)) {
    summary.totalTransfers += 1;
    summary.totalVolumeUsd += claim.amountUsd;
  } else {
    summary.unpaidOrders += 1;
  }
  if (claim.status === 'settled') summary.settledTransfers += 1;
  if (claim.status === 'funded' || claim.status === 'paying' || claim.status === 'claimed') {
    summary.pendingTransfers += 1;
  }
  pushUnique(summary.countries, claim.country);
  pushUniqueMethod(summary.payoutMethods, claim.payoutMethod);
}

function isOpenReceiverClaim(claim: Claim): boolean {
  return claim.code.startsWith('STL-') && ['funded', 'delivering', 'paying'].includes(claim.status);
}

function isRefundablePayment(claim: Claim): boolean {
  return claim.code.startsWith('PAY-')
    && ['funded', 'refund_pending', 'refunding'].includes(claim.status)
    && !claim.payoutDetails?.generatedClaimCode;
}

export function buildAdminReconciliation(
  claims: Claim[],
  balances: AdminEscrowBalance[] = [],
): AdminReconciliationData {
  const receiverClaims = claims.filter(isOpenReceiverClaim);
  const refundablePayments = claims.filter(isRefundablePayment);
  const claimCodes = new Set(claims.map((claim) => claim.code));
  const missingGeneratedClaimCodes = claims
    .map((claim) => claim.payoutDetails?.generatedClaimCode || '')
    .filter((code) => code.startsWith('STL-') && !claimCodes.has(code))
    .sort();
  const openReceiverClaimsUsd = receiverClaims.reduce((sum, claim) => sum + claim.amountUsd, 0);
  const refundablePaymentsUsd = refundablePayments.reduce((sum, claim) => sum + claim.amountUsd, 0);
  const escrowBalanceUsd = balances
    .filter((balance) => balance.status === 'ok')
    .reduce((sum, balance) => sum + balance.balanceUsd, 0);
  const openObligationsUsd = openReceiverClaimsUsd + refundablePaymentsUsd;

  // Obligations belong to one specific chain+token — a $50 surplus on Celo
  // does nothing for a claim that needs USDC on Base. Bucket by rail so a
  // shortfall on any single rail stays visible instead of being averaged
  // away by the aggregate.
  const railKey = (chain: string, token: string) => `${chain.toLowerCase()}:${token.toLowerCase()}`;
  const obligationsByRail = new Map<string, number>();
  for (const claim of [...receiverClaims, ...refundablePayments]) {
    const key = railKey(claim.sourceChain, claim.sourceToken);
    obligationsByRail.set(key, (obligationsByRail.get(key) || 0) + claim.amountUsd);
  }
  const railBalances: AdminEscrowRail[] = balances.map((balance) => {
    const obligationsUsd = obligationsByRail.get(railKey(balance.chainId, balance.token)) || 0;
    const availableUsd = balance.status === 'ok' ? balance.balanceUsd : 0;
    return {
      ...balance,
      obligationsUsd: Number(obligationsUsd.toFixed(2)),
      netUsd: Number((availableUsd - obligationsUsd).toFixed(2)),
    };
  });

  return {
    generatedClaimCodes: receiverClaims.length,
    missingGeneratedClaimCodes,
    openReceiverClaimsUsd: Number(openReceiverClaimsUsd.toFixed(2)),
    refundablePaymentsUsd: Number(refundablePaymentsUsd.toFixed(2)),
    openObligationsUsd: Number(openObligationsUsd.toFixed(2)),
    escrowBalanceUsd: Number(escrowBalanceUsd.toFixed(2)),
    unmatchedEscrowUsd: Number((escrowBalanceUsd - openObligationsUsd).toFixed(2)),
    receiverClaimCodes: receiverClaims.map((claim) => claim.code).sort(),
    refundablePaymentCodes: refundablePayments.map((claim) => claim.code).sort(),
    balances: railBalances,
  };
}

export function buildAdminDashboard(
  claims: Claim[],
  now = Date.now(),
  balances: AdminEscrowBalance[] = [],
): AdminDashboardData {
  const users = new Map<string, AdminUserSummary>();

  for (const claim of claims) {
    const senderId = `sender:${claim.senderChatId}`;
    const sender = users.get(senderId) || {
      id: senderId,
      role: 'sender' as Role,
      label: claim.senderName?.trim() || `Sender ${claim.senderChatId}`,
      senderChatId: claim.senderChatId,
      firstSeenAt: claim.createdAt,
      lastActivityAt: claim.createdAt,
      totalTransfers: 0,
      totalVolumeUsd: 0,
      settledTransfers: 0,
      pendingTransfers: 0,
      unpaidOrders: 0,
      countries: [],
      payoutMethods: [],
      statusCounts: blankStatusCounts(),
    };
    sender.role = mergeRole(sender.role, 'sender');
    if (!sender.label && claim.senderName) sender.label = claim.senderName;
    applyClaim(sender, claim);
    users.set(senderId, sender);

    const receiver = resolveReceiver(claim);
    if (!receiver) continue;

    const receiverSummary = users.get(receiver.key) || {
      id: receiver.key,
      role: 'receiver' as Role,
      label: receiver.label,
      receiverKey: receiver.key,
      firstSeenAt: claim.createdAt,
      lastActivityAt: claim.createdAt,
      totalTransfers: 0,
      totalVolumeUsd: 0,
      settledTransfers: 0,
      pendingTransfers: 0,
      unpaidOrders: 0,
      countries: [],
      payoutMethods: [],
      statusCounts: blankStatusCounts(),
    };
    receiverSummary.role = mergeRole(receiverSummary.role, 'receiver');
    if (!receiverSummary.label) receiverSummary.label = receiver.label;
    applyClaim(receiverSummary, claim);
    users.set(receiver.key, receiverSummary);
  }

  const userList = [...users.values()]
    .map((user) => ({
      ...user,
      countries: [...user.countries].sort((a, b) => a.localeCompare(b)),
      payoutMethods: [...user.payoutMethods].sort((a, b) => a.localeCompare(b)),
      totalVolumeUsd: Number(user.totalVolumeUsd.toFixed(2)),
    }))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.totalTransfers - a.totalTransfers || a.label.localeCompare(b.label));

  const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const todayStart = dayStart.getTime();

  const totalSenders = userList.filter((user) => user.role === 'sender' || user.role === 'both').length;
  const totalReceivers = userList.filter((user) => user.role === 'receiver' || user.role === 'both').length;
  const activeUsers7d = userList.filter((user) => user.lastActivityAt >= sevenDaysAgo).length;
  const newUsersToday = userList.filter((user) => user.firstSeenAt >= todayStart).length;
  const unpaidOrders = claims.filter((claim) => !wasEverFunded(claim)).length;

  return {
    generatedAt: now,
    totalClaims: claims.length,
    unpaidOrders,
    stats: {
      totalUsers: userList.length,
      totalSenders,
      totalReceivers,
      activeUsers7d,
      newUsersToday,
    },
    reconciliation: buildAdminReconciliation(claims, balances),
    users: userList,
  };
}

export function isValidClaimStatus(value: string): value is ClaimStatus {
  return ALL_STATUSES.includes(value as ClaimStatus);
}
