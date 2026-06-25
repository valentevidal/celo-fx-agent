import { getClaim, updateClaimStatus, getSession } from './src/state';

async function simulateClaimantFlow() {
  console.log("🚀 Starting Claimant Simulation: Recipient Claims $0.50\n");

  const claimCode = 'STL-D001742B1F83';
  const recipientChatId = 987654321; // Simulated recipient's Telegram ID

  console.log(`1️⃣ Recipient opens Telegram and sends: /claim ${claimCode}`);
  
  const claim = getClaim(claimCode);
  if (!claim) {
    console.log("❌ Claim not found.");
    return;
  }

  if (claim.expiresAt < Date.now()) {
    console.log("❌ Claim has expired.");
    return;
  }

  if (claim.status === 'claimed' || claim.status === 'settled') {
    console.log("❌ Claim has already been settled.");
    return;
  }

  console.log(`   ✅ Bot validates code. Status is currently: '${claim.status}'`);
  console.log(`   💰 Amount: $${claim.amountUsd} | Destination: ${claim.country} (${claim.currency})`);

  console.log("\n2️⃣ Bot prompts recipient with payout options:");
  console.log("   [ 🏦 Bank account ]  [ 📱 Airtime & data ]");
  console.log("   [ 💳 Virtual card ]   [ 🪙 Crypto wallet ]");

  console.log("\n3️⃣ Recipient clicks: [ 🪙 Crypto wallet ]");
  
  // Simulate session update
  const session = getSession(recipientChatId);
  session.stage = 'awaiting_payout_details';
  session.pendingClaimCode = claimCode;
  session.payoutMethod = 'wallet';

  console.log("   🤖 Bot: 'Please paste your wallet address (0x... for EVM, or Solana address).'");

  console.log("\n4️⃣ Recipient replies with their wallet address:");
  const recipientWallet = "0x742d35Cc6634C0532925a3b844Bc454e4438f44e";
  console.log(`   👤 User: "${recipientWallet}"`);

  console.log("\n5️⃣ Bot processes payout and updates state...");
  
  // In a real scenario, this is where the bot would trigger the actual payout 
  // (e.g., calling a payout provider API or executing the smart contract claimFunds function).
  // For this simulation, we mark it as settled.
  
  updateClaimStatus(claimCode, 'settled', {
    payoutMethod: 'wallet',
    payoutDetails: { address: recipientWallet }
  });

  console.log("   ✅ Payout confirmed by provider.");
  console.log("   💾 SQLite updated: status changed from 'funded' -> 'settled'");

  console.log("\n" + "═".repeat(65));
  console.log("📱 TELEGRAM BOT OUTPUT (What the recipient sees):");
  console.log("═".repeat(65));
  console.log(`✅ **Paid!**\n\n` +
    `$${claim.amountUsd} → ~${claim.expectedLocalAmount} ${claim.currency}\n` +
    `Wallet payout to ${recipientWallet.slice(0, 10)}...\n` +
    `Payout confirmed by provider`);
  console.log("═".repeat(65));

  console.log("\n💾 Final Database State:");
  console.log("   sqlite3 settley.db 'SELECT code, status, payout_method, payout_details FROM claims WHERE code = \"STL-D001742B1F83\";'");
}

simulateClaimantFlow().catch(console.error);
