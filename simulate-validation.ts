import { getClaim, updateClaimStatus, getSession } from './src/state';

async function simulateClaimantValidationFlow() {
  console.log("🚀 Starting Claimant Validation Simulation\n");

  const claimCode = 'STL-D001742B1F83';
  const recipientChatId = 987654321;

  // Reset claim to funded for this test
  updateClaimStatus(claimCode, 'funded', {});

  console.log(`1️⃣ Recipient sends: /claim ${claimCode}`);
  const claim = getClaim(claimCode);
  console.log(`   ✅ Bot validates code. Amount: $${claim!.amountUsd} | Destination: ${claim!.country}`);

  console.log("\n2️⃣ Bot prompts: 'How would you like to receive your funds?'");
  console.log("   [ 🏦 Bank account ]  [ 📱 Airtime & data ]");
  console.log("   [ 💳 Virtual card ]   [ 🪙 Crypto wallet ]");

  console.log("\n3️⃣ Recipient clicks: [ 🪙 Crypto wallet ]");
  const session = getSession(recipientChatId);
  session.stage = 'awaiting_payout_details';
  session.pendingClaimCode = claimCode;
  session.payoutMethod = 'wallet';
  console.log("   🤖 Bot: 'Please paste your wallet address (0x... for EVM, or Solana address).'");

  console.log("\n4️⃣ Recipient replies with INVALID address:");
  const badAddress = "0x742d35Cc6634C0532925a3b844Bc454e4438f44"; // Missing last char
  console.log(`   👤 User: "${badAddress}"`);
  
  // Simulate validation logic from src/index.ts
  const isValidWallet = /^0x[a-fA-F0-9]{40}$/.test(badAddress);
  if (!isValidWallet) {
    console.log("   ⚠️ Bot: 'That doesn't look like a valid EVM wallet address. Please ensure it starts with 0x and is 42 characters long.'");
    console.log("   (Stage remains 'awaiting_payout_details', allowing retry)");
  }

  console.log("\n5️⃣ Recipient replies with VALID address:");
  const goodAddress = "0x742d35Cc6634C0532925a3b844Bc454e4438f44e";
  console.log(`   👤 User: "${goodAddress}"`);
  
  const isValidGood = /^0x[a-fA-F0-9]{40}$/.test(goodAddress);
  if (isValidGood) {
    console.log("   ✅ Bot validates address format.");
    
    // Simulate payout execution
    updateClaimStatus(claimCode, 'settled', {
      payoutMethod: 'wallet',
      payoutDetails: { address: goodAddress, chain: 'evm' }
    });
    console.log("   💾 SQLite updated: status changed to 'settled'");
    console.log("   🚀 PAYOUT EXECUTION HOOK TRIGGERED: Moving funds from escrow to designated wallet.");
  }

  console.log("\n" + "═".repeat(65));
  console.log("📱 TELEGRAM BOT OUTPUT:");
  console.log("═".repeat(65));
  console.log(`✅ **Paid!**\n\n` +
    `$${claim!.amountUsd} → ~${claim!.expectedLocalAmount} ${claim!.currency}\n` +
    `Wallet payout to ${goodAddress.slice(0, 10)}...\n` +
    `Payout confirmed by provider`);
  console.log("═".repeat(65));

  console.log("\n💾 Final Database State:");
  console.log("   sqlite3 settley.db 'SELECT code, status, payout_method, payout_details FROM claims WHERE code = \"STL-D001742B1F83\";'");
}

simulateClaimantValidationFlow().catch(console.error);
