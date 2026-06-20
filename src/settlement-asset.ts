import { type ChainId } from './chains';

export interface SettlementAsset {
  chain: ChainId;
  token: 'USDC';
  switchAsset: string;
  moonpayCurrencyCode: string;
  networkLabel: string;
}

const SUPPORTED: Record<string, Omit<SettlementAsset, 'switchAsset'>> = {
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

export function getSettlementAsset(): SettlementAsset {
  const switchAsset = (process.env.SWITCH_ASSET || 'base:usdc').trim().toLowerCase();
  const supported = SUPPORTED[switchAsset];
  if (!supported) {
    throw new Error(`Unsupported settlement asset "${switchAsset}". Use base:usdc or arbitrum:usdc.`);
  }

  return {
    ...supported,
    switchAsset,
    moonpayCurrencyCode: process.env.MOONPAY_CURRENCY_CODE || supported.moonpayCurrencyCode,
  };
}

export function isDeterministicPaymentAsset(chain: ChainId, token: string): boolean {
  return token.toUpperCase() === 'USDC' && (chain === 'base' || chain === 'arbitrum');
}
