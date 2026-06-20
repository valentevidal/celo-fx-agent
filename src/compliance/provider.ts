import type { VerificationProvider } from './types';
import { manualProvider } from './providers/manual';

const providers: Record<string, VerificationProvider> = {
  manual: manualProvider,
};

/** Add a vendor adapter here (e.g. providers['sumsub'] = sumsubProvider)
 * once one is chosen — nothing else in the app needs to change. */
export function registerProvider(key: string, provider: VerificationProvider): void {
  providers[key.trim().toLowerCase()] = provider;
}

/** Selected via COMPLIANCE_PROVIDER, defaulting to the in-house manual tier. */
export function getActiveProvider(): VerificationProvider {
  const key = (process.env.COMPLIANCE_PROVIDER || 'manual').trim().toLowerCase();
  const provider = providers[key];
  if (!provider) {
    throw new Error(`Unknown COMPLIANCE_PROVIDER "${key}". Registered providers: ${Object.keys(providers).join(', ')}`);
  }
  return provider;
}
