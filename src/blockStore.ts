import * as fs from 'fs';
import * as path from 'path';
import { type ChainId } from './chains';

const BLOCK_STORE_PATH = fs.existsSync('/data')
  ? '/data/last_blocks.json'
  : path.join(process.cwd(), 'last_blocks.json');

export function getLastScannedBlock(chainId: ChainId): bigint {
  try {
    if (!fs.existsSync(BLOCK_STORE_PATH)) return 0n;
    const data = JSON.parse(fs.readFileSync(BLOCK_STORE_PATH, 'utf-8'));
    return BigInt(data[chainId] || 0);
  } catch {
    return 0n;
  }
}

export function setLastScannedBlock(chainId: ChainId, blockNumber: bigint): void {
  try {
    let data: Record<string, string> = {};
    if (fs.existsSync(BLOCK_STORE_PATH)) {
      data = JSON.parse(fs.readFileSync(BLOCK_STORE_PATH, 'utf-8'));
    }
    data[chainId] = blockNumber.toString();
    fs.writeFileSync(BLOCK_STORE_PATH, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('Failed to save last scanned block:', e);
  }
}
