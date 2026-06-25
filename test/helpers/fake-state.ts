import type { Claim, ClaimStatus, PayoutMethod, Session, SenderKyc, ComplianceProfile, ComplianceDocument } from '../../src/state';

/**
 * In-memory stand-in for src/state.ts (real impl is Supabase-backed). Mirrors
 * the locking/guard semantics of the real functions (e.g. lockClaimForPayout
 * only succeeds from 'funded'/'delivering', markClaimFundedFromPending only
 * from 'pending') so behavioral tests exercise the same control flow the
 * bot handlers rely on.
 */
export function createFakeStateStore() {
  const sessions = new Map<number, Session>();
  const claims = new Map<string, Claim>();
  const senderKyc = new Map<number, SenderKyc>();
  const complianceProfiles = new Map<number, ComplianceProfile>();
  const complianceDocuments = new Map<string, ComplianceDocument>();

  return {
    sessions,
    claims,
    senderKyc,
    complianceProfiles,
    complianceDocuments,

    reset(): void {
      sessions.clear();
      claims.clear();
      senderKyc.clear();
      complianceProfiles.clear();
      complianceDocuments.clear();
    },

    async getSenderKyc(chatId: number): Promise<SenderKyc | undefined> {
      const k = senderKyc.get(chatId);
      return k ? { ...k } : undefined;
    },

    async saveSenderKyc(chatId: number, kyc: SenderKyc): Promise<void> {
      senderKyc.set(chatId, { ...kyc });
    },

    async deleteSenderKyc(chatId: number): Promise<void> {
      senderKyc.delete(chatId);
    },

    async getComplianceProfile(chatId: number): Promise<ComplianceProfile | undefined> {
      const p = complianceProfiles.get(chatId);
      return p ? { ...p } : undefined;
    },

    async saveComplianceProfile(profile: ComplianceProfile): Promise<boolean> {
      complianceProfiles.set(profile.chatId, { ...profile });
      return true;
    },

    async updateComplianceStatus(): Promise<boolean> {
      return false;
    },

    async saveComplianceDocument(document: ComplianceDocument): Promise<boolean> {
      complianceDocuments.set(document.id, { ...document });
      return true;
    },

    async listComplianceDocuments(chatId: number): Promise<ComplianceDocument[]> {
      return [...complianceDocuments.values()].filter((d) => d.chatId === chatId);
    },

    async getSession(chatId: number): Promise<Session> {
      let s = sessions.get(chatId);
      if (!s) {
        s = { stage: 'idle' };
        sessions.set(chatId, s);
      }
      return { ...s };
    },

    async saveSession(chatId: number, s: Session): Promise<void> {
      sessions.set(chatId, { ...s });
    },

    async deleteSession(chatId: number): Promise<void> {
      sessions.delete(chatId);
    },

    async getClaim(code: string): Promise<Claim | undefined> {
      const c = claims.get(code);
      return c ? { ...c } : undefined;
    },

    async setClaim(code: string, claim: Claim): Promise<void> {
      claims.set(code, { ...claim });
    },

    async updateClaimStatus(
      code: string,
      status: ClaimStatus,
      updates: Partial<Claim> = {},
    ): Promise<void> {
      const existing = claims.get(code);
      if (!existing) return;
      claims.set(code, { ...existing, status, ...updates });
    },

    async lockClaimForPayout(
      code: string,
      payoutMethod: PayoutMethod,
      payoutDetails: Record<string, string>,
    ): Promise<boolean> {
      const existing = claims.get(code);
      if (!existing || !['funded', 'delivering'].includes(existing.status)) return false;
      claims.set(code, { ...existing, status: 'paying', payoutMethod, payoutDetails });
      return true;
    },

    async getSenderClaims(senderChatId: number): Promise<Claim[]> {
      return [...claims.values()].filter((c) => c.senderChatId === senderChatId);
    },

    async generateClaimCode(): Promise<string> {
      let code: string;
      do {
        code = 'STL-' + Math.random().toString(16).slice(2, 14).toUpperCase();
      } while (claims.has(code));
      return code;
    },

    async getClaimBySourceTxHash(txHash: string): Promise<Claim | undefined> {
      for (const c of claims.values()) {
        if (c.sourceTxHash && c.sourceTxHash.includes(txHash)) return { ...c };
      }
      return undefined;
    },

    async markClaimFundedFromPending(
      code: string,
      sourceChain: Claim['sourceChain'],
      sourceToken: string,
      sourceTxHash: string,
      payoutDetails: Record<string, string> = {},
    ): Promise<boolean> {
      const hashes = sourceTxHash.split(',').map((h) => h.trim()).filter(Boolean);
      for (const hash of hashes) {
        for (const c of claims.values()) {
          if (c.code !== code && c.sourceTxHash && c.sourceTxHash.includes(hash)) return false;
        }
      }
      const existing = claims.get(code);
      if (!existing || existing.status !== 'pending') return false;
      claims.set(code, {
        ...existing,
        status: 'funded',
        sourceChain,
        sourceToken,
        sourceTxHash,
        payoutDetails: Object.keys(payoutDetails).length ? payoutDetails : undefined,
      });
      return true;
    },

    async matchDeposit(): Promise<void> {
      // No deposits ledger in the fake store — no-op.
    },

    // The functions below aren't exercised by any current behavioral test,
    // but scanner.ts/recovery.ts statically import them from ../state, and
    // mocking a module replaces *all* of its named exports — every name any
    // transitively-loaded module imports from ../state must be present here
    // or the real ESM loader throws "does not provide an export named X".
    async getScanCursor(): Promise<bigint> {
      return 0n;
    },
    async setScanCursor(): Promise<void> {},
    async recordDeposits(): Promise<void> {},
    async getUnmatchedDeposits(): Promise<any[]> {
      return [];
    },
    async findClaimByPayerWallet(): Promise<Claim | undefined> {
      return undefined;
    },
    async reviveExpiredToFunded(): Promise<boolean> {
      return false;
    },
    supabase(): any {
      throw new Error('supabase() is not mocked — this code path should not run in tests');
    },
  };
}

export type FakeStateStore = ReturnType<typeof createFakeStateStore>;

export function makeClaim(overrides: Partial<Claim> = {}): Claim {
  const now = Date.now();
  return {
    id: overrides.code || 'STL-TEST',
    code: overrides.code || 'STL-TEST',
    senderChatId: 1,
    senderName: 'Ada',
    amountUsd: 50,
    sourceChain: 'celo',
    sourceToken: 'USDC',
    sourceTxHash: '0xabc',
    currency: 'NGN',
    country: 'Nigeria',
    expectedLocalAmount: 75000,
    rate: 1500,
    status: 'funded',
    paymentLink: '',
    createdAt: now,
    expiresAt: now + 30 * 24 * 60 * 60 * 1000,
    ...overrides,
  };
}
