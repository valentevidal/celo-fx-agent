import { setClaim, getClaim, updateClaimStatus, generateClaimCode } from './src/state';

async function simulateReceipt() {
  console.log("🚀 Starting Local Simulation: Payment Receipt & State Transition\n");

  // 1. Generate a claim code
  const claimCode = generateClaimCode();
  console.log(`1️⃣ Generated Claim Code: ${claimCode}`);

  // 2. Create a pending claim (simulating what happens when user clicks "Open payment page")
  const amountUsd = 0.5;
  const now = Date.now();
  
  setClaim(claimCode, {
    id: claimCode,
    code: claimCode,
    senderChatId: 795232660, // Your actual Telegram Chat ID
    amountUsd: amountUsd,
    sourceChain: 'base',
    sourceToken: 'USDT',
    sourceTxHash: '',
    currency: 'NGN',
    country: 'Nigeria',
    expectedLocalAmount: 700,
    rate: 1400,
    status: 'pending',
    paymentLink: `http://localhost:3000/pay.html?code=${claimCode}&amount=${amountUsd}`,
    createdAt: now,
    expiresAt: now + 5 * 60 * 1000,
  });
  console.log(`2️⃣ Created pending claim in SQLite for $${amountUsd} USDT on Base.`);

  // 3. Simulate the watcher checking for payments
  console.log(`3️⃣ Background watcher scanning Base for incoming USDT >= $${amountUsd}...`);
  
  // Mocking the watcher result to guarantee the simulation succeeds without needing a real tx right now.
  // This matches the exact return type of scanAllChains().
  const mockWatcherResult = {
    found: true,
    txHash: '0x8f3b2a1c9d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a',
    amount: 500000n, // 0.5 USDT (6 decimals)
    chain: 'base' as const,
    token: 'USDT',
  };

  console.log(`   ✅ Watcher detected transfer!`);
  console.log(`      Tx Hash: ${mockWatcherResult.txHash}`);
  console.log(`      Chain: ${mockWatcherResult.chain}`);
  console.log(`      Token: ${mockWatcherResult.token}`);

  // 4. Update claim status (this is exactly what src/index.ts does when result.found is true)
  updateClaimStatus(claimCode, 'funded', {
    sourceChain: mockWatcherResult.chain,
    sourceToken: mockWatcherResult.token,
    sourceTxHash: mockWatcherResult.txHash,
  });
  console.log(`4️⃣ Updated claim status in SQLite: 'pending' -> 'funded'`);

  // 5. Print the exact Telegram message the bot would send
  const claim = getClaim(claimCode);
  console.log("\n" + "═".repeat(65));
  console.log("📱 TELEGRAM BOT OUTPUT (What you would see on your phone):");
  console.log("═".repeat(65));
  console.log(`✅ **$${claim!.amountUsd} ${mockWatcherResult.token} received!** on Base`);
  console.log(`\nYour claim code is: **${claim!.code}**`);
  console.log(`\nHow would you like to deliver it to the recipient?`);
  console.log(`[ 📧 Email to recipient ]`);
  console.log(`[ ✈️ Send Telegram link ]`);
  console.log(`[ 📋 Copy code ]`);
  console.log("═".repeat(65));

  console.log("\n💾 State persisted to settley.db. You can inspect it with:");
  console.log("   sqlite3 settley.db 'SELECT code, status, source_chain, source_tx_hash FROM claims;'");
}

simulateReceipt().catch(console.error);
