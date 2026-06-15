import { createPublicClient, createWalletClient, http, parseUnits, type Address, type Hash } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum, base, celo } from 'viem/chains';
import { getEvmChain, type ChainId } from './chains';
import { type Claim } from './state';

const ERC20_ABI = [
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
    ],
    outputs: [{ name: 'success', type: 'bool' }],
  },
] as const;

export interface WalletPayoutResult {
  chain: ChainId;
  token: string;
  amount: bigint;
  txHash: Hash;
}

export interface WalletRefundResult {
  chain: ChainId;
  token: string;
  amount: bigint;
  txHash: Hash;
  recipient: Address;
}

export interface WalletRefundTransfer {
  token: string;
  amount: string;
}

function getEvmPayoutPrivateKey(): `0x${string}` {
  const key = (process.env.EVM_PRIVATE_KEY || process.env.ESCROW_PRIVATE_KEY || '').trim();
  if (!key) throw new Error('EVM payout key is not configured');
  return key.startsWith('0x') ? (key as `0x${string}`) : (`0x${key}` as `0x${string}`);
}

function getChainConfig(chainId: ChainId) {
  if (chainId === 'celo') return celo;
  if (chainId === 'arbitrum') return arbitrum;
  if (chainId === 'base') return base;
  throw new Error(`Unsupported payout chain: ${chainId}`);
}

export async function executeWalletPayout(claim: Claim, recipient: Address): Promise<WalletPayoutResult> {
  if (claim.sourceChain === 'solana') {
    throw new Error('Solana wallet payouts are not configured in this deployment');
  }

  const chain = getEvmChain(claim.sourceChain);
  if (!chain) throw new Error(`Unsupported source chain: ${claim.sourceChain}`);

  const token = chain.tokens.find((candidate) => candidate.symbol === claim.sourceToken);
  if (!token) throw new Error(`Unsupported payout token ${claim.sourceToken} on ${claim.sourceChain}`);

  const account = privateKeyToAccount(getEvmPayoutPrivateKey());
  if (account.address.toLowerCase() !== chain.escrowWallet.toLowerCase()) {
    throw new Error('Escrow wallet address does not match configured payout private key');
  }

  const amount = parseUnits(claim.amountUsd.toString(), token.decimals);
  const viemChain = getChainConfig(claim.sourceChain);
  const publicClient = createPublicClient({ chain: viemChain, transport: http(chain.rpc) });
  const walletClient = createWalletClient({ account, chain: viemChain, transport: http(chain.rpc) });

  const txHash = await walletClient.writeContract({
    address: token.address,
    abi: ERC20_ABI,
    functionName: 'transfer',
    args: [recipient, amount],
  });

  await publicClient.waitForTransactionReceipt({ hash: txHash });

  return {
    chain: claim.sourceChain,
    token: token.symbol,
    amount,
    txHash,
  };
}

export async function executeWalletRefund(claim: Claim, recipient: Address): Promise<WalletRefundResult> {
  if (claim.sourceChain === 'solana') {
    throw new Error('Solana refunds are not configured in this deployment');
  }

  const chain = getEvmChain(claim.sourceChain);
  if (!chain) throw new Error(`Unsupported refund chain: ${claim.sourceChain}`);

  const token = chain.tokens.find((candidate) => candidate.symbol === claim.sourceToken);
  if (!token) throw new Error(`Unsupported refund token ${claim.sourceToken} on ${claim.sourceChain}`);

  const account = privateKeyToAccount(getEvmPayoutPrivateKey());
  if (account.address.toLowerCase() !== chain.escrowWallet.toLowerCase()) {
    throw new Error('Escrow wallet address does not match configured payout private key');
  }

  const amount = parseUnits(claim.amountUsd.toString(), token.decimals);
  const viemChain = getChainConfig(claim.sourceChain);
  const publicClient = createPublicClient({ chain: viemChain, transport: http(chain.rpc) });
  const walletClient = createWalletClient({ account, chain: viemChain, transport: http(chain.rpc) });

  const txHash = await walletClient.writeContract({
    address: token.address,
    abi: ERC20_ABI,
    functionName: 'transfer',
    args: [recipient, amount],
  });

  await publicClient.waitForTransactionReceipt({ hash: txHash });

  return {
    chain: claim.sourceChain,
    token: token.symbol,
    amount,
    txHash,
    recipient,
  };
}

export async function executeWalletRefundPlan(
  claim: Claim,
  recipient: Address,
  transfers: WalletRefundTransfer[],
): Promise<WalletRefundResult[]> {
  if (claim.sourceChain === 'solana') {
    throw new Error('Solana refunds are not configured in this deployment');
  }

  const chain = getEvmChain(claim.sourceChain);
  if (!chain) throw new Error(`Unsupported refund chain: ${claim.sourceChain}`);

  const account = privateKeyToAccount(getEvmPayoutPrivateKey());
  if (account.address.toLowerCase() !== chain.escrowWallet.toLowerCase()) {
    throw new Error('Escrow wallet address does not match configured payout private key');
  }

  const viemChain = getChainConfig(claim.sourceChain);
  const publicClient = createPublicClient({ chain: viemChain, transport: http(chain.rpc) });
  const walletClient = createWalletClient({ account, chain: viemChain, transport: http(chain.rpc) });
  const results: WalletRefundResult[] = [];

  for (const transfer of transfers) {
    const token = chain.tokens.find((candidate) => candidate.symbol === transfer.token);
    if (!token) throw new Error(`Unsupported refund token ${transfer.token} on ${claim.sourceChain}`);
    const amount = BigInt(transfer.amount);

    const txHash = await walletClient.writeContract({
      address: token.address,
      abi: ERC20_ABI,
      functionName: 'transfer',
      args: [recipient, amount],
    });

    await publicClient.waitForTransactionReceipt({ hash: txHash });
    results.push({
      chain: claim.sourceChain,
      token: token.symbol,
      amount,
      txHash,
      recipient,
    });
  }

  return results;
}
