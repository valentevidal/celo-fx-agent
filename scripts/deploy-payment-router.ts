import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import solc from 'solc';
import { createPublicClient, createWalletClient, http, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrum, base, celo } from 'viem/chains';
import { getEvmChain, requireEvmEscrowWallet, type ChainId } from '../src/chains';

const TARGET_CHAINS = (process.argv[2] || 'celo')
  .split(',')
  .map((chain) => chain.trim())
  .filter(Boolean) as ChainId[];

function getPrivateKey(): `0x${string}` {
  const key = (process.env.EVM_PRIVATE_KEY || process.env.ESCROW_PRIVATE_KEY || '').trim();
  if (!key) throw new Error('EVM_PRIVATE_KEY or ESCROW_PRIVATE_KEY is required');
  return key.startsWith('0x') ? (key as `0x${string}`) : (`0x${key}` as `0x${string}`);
}

function getViemChain(chainId: ChainId) {
  if (chainId === 'celo') return celo;
  if (chainId === 'arbitrum') return arbitrum;
  if (chainId === 'base') return base;
  throw new Error(`Unsupported deploy chain: ${chainId}`);
}

function compile() {
  const sourcePath = path.join(process.cwd(), 'contracts', 'PaymentReferenceRouter.sol');
  const source = fs.readFileSync(sourcePath, 'utf8');
  const input = {
    language: 'Solidity',
    sources: {
      'PaymentReferenceRouter.sol': { content: source },
    },
    settings: {
      outputSelection: {
        '*': {
          '*': ['abi', 'evm.bytecode.object'],
        },
      },
    },
  };

  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors || []).filter((error: { severity: string }) => error.severity === 'error');
  if (errors.length) {
    throw new Error(errors.map((error: { formattedMessage: string }) => error.formattedMessage).join('\n'));
  }

  const contract = output.contracts['PaymentReferenceRouter.sol'].PaymentReferenceRouter;
  return {
    abi: contract.abi,
    bytecode: `0x${contract.evm.bytecode.object}` as `0x${string}`,
  };
}

async function deploy(chainId: ChainId, abi: any, bytecode: `0x${string}`) {
  const chain = getEvmChain(chainId);
  if (!chain) throw new Error(`Unsupported chain: ${chainId}`);

  const account = privateKeyToAccount(getPrivateKey());
  const escrowWallet = requireEvmEscrowWallet(chainId);
  if (account.address.toLowerCase() !== escrowWallet.toLowerCase()) {
    throw new Error(`${chainId}: deploy key address ${account.address} does not match EVM_ESCROW_WALLET ${escrowWallet}`);
  }

  const viemChain = getViemChain(chainId);
  const publicClient = createPublicClient({ chain: viemChain, transport: http(chain.rpc) });
  const walletClient = createWalletClient({ account, chain: viemChain, transport: http(chain.rpc) });

  const hash = await walletClient.deployContract({
    abi,
    bytecode,
    args: [escrowWallet as Address],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });

  console.log(`${chainId}: ${receipt.contractAddress}`);
  console.log(`PAYMENT_ROUTER_${chainId.toUpperCase()}_ADDRESS=${receipt.contractAddress}`);
}

async function main() {
  const { abi, bytecode } = compile();
  for (const chainId of TARGET_CHAINS) {
    await deploy(chainId, abi, bytecode);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
