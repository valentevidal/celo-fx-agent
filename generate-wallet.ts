import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const pk = generatePrivateKey();
const account = privateKeyToAccount(pk);

console.log("🔑 NEW ESCROW WALLET GENERATED");
console.log(`Address: ${account.address}`);
console.log(`PrivateKey: ${pk}`);
console.log("\n⚠️  SAVE THIS PRIVATE KEY SECURELY. Do not share it.");
