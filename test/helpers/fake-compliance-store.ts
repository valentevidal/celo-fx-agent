import type { VerificationRecord } from '../../src/compliance/types';
import type { ComplianceDecision } from '../../src/compliance/store';

/** In-memory stand-in for src/compliance/store.ts (real impl is Supabase-backed). */
export function createFakeComplianceStore() {
  const records = new Map<number, VerificationRecord>();
  const decisions: ComplianceDecision[] = [];

  return {
    records,
    decisions,

    reset(): void {
      records.clear();
      decisions.length = 0;
    },

    async getVerificationRecord(chatId: number): Promise<VerificationRecord | undefined> {
      const r = records.get(chatId);
      return r ? { ...r } : undefined;
    },

    async upsertVerificationRecord(record: VerificationRecord): Promise<void> {
      records.set(record.chatId, { ...record });
    },

    async getPendingVerificationRecords(limit = 50): Promise<VerificationRecord[]> {
      return [...records.values()].filter((r) => r.status === 'pending').slice(0, limit);
    },

    async recordComplianceDecision(decision: ComplianceDecision): Promise<void> {
      decisions.push({ ...decision });
    },

    async getRecentComplianceDecisions(limit = 100): Promise<ComplianceDecision[]> {
      return decisions.slice(-limit).reverse();
    },
  };
}

export type FakeComplianceStore = ReturnType<typeof createFakeComplianceStore>;
