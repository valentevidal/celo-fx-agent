import { type ChainId } from './chains';

export interface SettlementAsset {
  chain: ChainId;
  token: 'USDC';
  asset: string;
  moonpayCurrencyCode: string;
  networkLabel: string;
}

const SUPPORTED: Record<string, Omit<SettlementAsset, 'asset'>> = {
  'base:usdc': {
    chain: 'base',
    token: 'USDC',
    moonpayCurrencyCode: 'usdc_base',
    networkLabel: 'Base',
  },
  'arbitrum:usdc': {
    chain: 'arbitrum',
    token: 'USDC',
    moonpayCurrencyCode: 'usdc_arbitrum',
    networkLabel: 'Arbitrum',
  },
};

function getSupportedAsset(asset: string, envName: string): SettlementAsset {
  const normalized = asset.trim().toLowerCase();
  const supported = SUPPORTED[normalized];
  if (!supported) {
    throw new Error(`Unsupported ${envName} "${normalized}". Use base:usdc or arbitrum:usdc.`);
  }

  return {
    ...supported,
    asset: normalized,
    moonpayCurrencyCode: process.env.MOONPAY_CURRENCY_CODE || supported.moonpayCurrencyCode,
  };
}

export function getDirectPaymentAsset(): SettlementAsset {
  return getSupportedAsset(process.env.DIRECT_PAYMENT_ASSET || 'base:usdc', 'DIRECT_PAYMENT_ASSET');
}

export function getOnrampSettlementAsset(): SettlementAsset {
  return getSupportedAsset(process.env.MOONPAY_SETTLEMENT_ASSET || 'arbitrum:usdc', 'MOONPAY_SETTLEMENT_ASSET');
}

export function isDeterministicPaymentAsset(chain: ChainId, token: string): boolean {
  return token.toUpperCase() === 'USDC' && (chain === 'base' || chain === 'arbitrum');
}
