import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  type Address,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum, base, celo } from 'viem/chains';
import { type ChainId, getEvmChain, requireEvmEscrowWallet } from './chains';
import { DEPOSIT_FACTORY_ABI, depositSalt } from './deposit-address';

type SweepStatus = 'swept' | 'skipped' | 'failed' | 'refunded';

export interface DepositSweepResult {
  status: SweepStatus;
  txHash?: string;
  reason?: string;
  error?: string;
}

export interface DepositSweepClients {
  walletClient: {
    writeContract: (request: ReturnType<typeof buildDepositSweepRequest>) => Promise<`0x${string}`>;
  };
  publicClient?: {
    waitForTransactionReceipt: (opts: { hash: `0x${string}` }) => Promise<unknown>;
  };
}

export function buildDepositSweepRequest(opts: {
  chainId: ChainId;
  factoryAddress: Address;
  paymentReference: string;
  tokenSymbol: string;
}) {
  const chain = getEvmChain(opts.chainId);
  if (!chain) throw new Error(`Unsupported sweep chain: ${opts.chainId}`);
  const token = chain.tokens.find((t) => t.symbol === opts.tokenSymbol);
  if (!token) throw new Error(`${opts.tokenSymbol} is not configured on ${opts.chainId}`);

  return {
    address: getAddress(opts.factoryAddress),
    abi: DEPOSIT_FACTORY_ABI,
    functionName: 'sweep' as const,
    args: [depositSalt(opts.paymentReference), getAddress(token.address)] as const,
  };
}

function configuredPrivateKey(privateKey?: string): `0x${string}` | undefined {
  const key = (privateKey ?? process.env.EVM_PRIVATE_KEY ?? process.env.ESCROW_PRIVATE_KEY ?? '').trim();
  if (!key) return undefined;
  return key.startsWith('0x') ? (key as `0x${string}`) : (`0x${key}` as `0x${string}`);
}

function viemChain(chainId: ChainId) {
  if (chainId === 'base') return base;
  if (chainId === 'arbitrum') return arbitrum;
  if (chainId === 'celo') return celo;
  throw new Error(`Unsupported sweep chain: ${chainId}`);
}

export function buildDepositRefundRequest(opts: {
  chainId: ChainId;
  factoryAddress: Address;
  paymentReference: string;
  tokenSymbol: string;
  recipientAddress: Address;
}) {
  const chain = getEvmChain(opts.chainId);
  if (!chain) throw new Error(`Unsupported refund chain: ${opts.chainId}`);
  const token = chain.tokens.find((t) => t.symbol === opts.tokenSymbol);
  if (!token) throw new Error(`${opts.tokenSymbol} is not configured on ${opts.chainId}`);

  return {
    address: getAddress(opts.factoryAddress),
    abi: DEPOSIT_FACTORY_ABI,
    functionName: 'refund' as const,
    args: [depositSalt(opts.paymentReference), getAddress(token.address), getAddress(opts.recipientAddress)] as const,
  };
}

/** Calls factory.refund to send vault funds directly to `recipientAddress`. */
export async function refundVaultToAddress(opts: {
  chainId: ChainId;
  factoryAddress: Address;
  paymentReference: string;
  tokenSymbol: string;
  recipientAddress: Address;
  privateKey?: string;
}): Promise<DepositSweepResult> {
  const request = buildDepositRefundRequest(opts);
  const chain = getEvmChain(opts.chainId);
  if (!chain) return { status: 'skipped', reason: 'unsupported_chain' };

  const privateKey = configuredPrivateKey(opts.privateKey);
  if (!privateKey) return { status: 'skipped', reason: 'missing_operator_key' };

  const account = privateKeyToAccount(privateKey);
  if (account.address.toLowerCase() !== requireEvmEscrowWallet(opts.chainId).toLowerCase()) {
    return { status: 'skipped', reason: 'operator_key_mismatch' };
  }

  const chainConfig = viemChain(opts.chainId);
  const walletClient = createWalletClient({ account, chain: chainConfig, transport: http(chain.rpc) });
  const publicClient = createPublicClient({ chain: chainConfig, transport: http(chain.rpc) });

  try {
    const txHash = await walletClient.writeContract(request);
    await publicClient.waitForTransactionReceipt({ hash: txHash });
    return { status: 'refunded', txHash };
  } catch (error) {
    return {
      status: 'failed',
      reason: 'refund_transaction_failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function sweepDepositAddress(opts: {
  chainId: ChainId;
  factoryAddress: Address;
  paymentReference: string;
  tokenSymbol: string;
  privateKey?: string;
  clients?: DepositSweepClients;
}): Promise<DepositSweepResult> {
  const request = buildDepositSweepRequest(opts);
  const chain = getEvmChain(opts.chainId);
  if (!chain) return { status: 'skipped', reason: 'unsupported_chain' };

  let clients: DepositSweepClients | undefined = opts.clients;
  if (!clients) {
    const privateKey = configuredPrivateKey(opts.privateKey);
    if (!privateKey) return { status: 'skipped', reason: 'missing_operator_key' };

    const account = privateKeyToAccount(privateKey);
    if (account.address.toLowerCase() !== requireEvmEscrowWallet(opts.chainId).toLowerCase()) {
      return { status: 'skipped', reason: 'operator_key_mismatch' };
    }

    const chainConfig = viemChain(opts.chainId);
    clients = {
      walletClient: createWalletClient({ account, chain: chainConfig, transport: http(chain.rpc) }),
      publicClient: createPublicClient({ chain: chainConfig, transport: http(chain.rpc) }),
    };
  }

  try {
    const activeClients = clients;
    const txHash = await activeClients.walletClient.writeContract(request);
    await activeClients.publicClient?.waitForTransactionReceipt({ hash: txHash });
    return { status: 'swept', txHash };
  } catch (error) {
    return {
      status: 'failed',
      reason: 'sweep_transaction_failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
