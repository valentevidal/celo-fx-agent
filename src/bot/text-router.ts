import { Markup, type Telegraf } from 'telegraf';
import { chainLabel } from '../chains';
import { txExplorerUrl, fmt } from '../format';
import { sendEmail, buildClaimEmail } from '../email';
import { CURRENCIES, supportedCurrencyList } from '../corridors';
import {
  cleanName, extractIntent, mergeIntentDraft, composeMissingDetailsPrompt,
  senderNameReply, transferDetailsReply,
} from '../llm';
import { lookupBankAccount, supportsPayoutChannel, type ParsedBankDetails } from '../switch';
import {
  parseWalletTransferPlan, executeWalletPayout, executeWalletPayoutPlan,
} from '../payout';
import {
  getSession, saveSession, deleteSession, getClaim, updateClaimStatus,
  lockClaimForPayout, saveComplianceProfile, saveComplianceDocument,
} from '../state';
import {
  idNumberFingerprint, isAdult, isRestrictedCountry, normalizeCountryCode, parseDateOfBirth,
} from '../compliance';
import { screenPersonWithOpenSanctions } from '../opensanctions';
import {
  analyzeIdentityDocumentUpload, complianceDocumentRiskReason, ComplianceDocumentError,
  type ComplianceUploadFile,
} from '../compliance-document';
import { showTransferForm, updateTransferForm } from './transfer-form';
import { payoutMethodKeyboard } from './keyboards';
import { finalizeConfirmedPayment } from './payment-flow';

/** Functions defined in sibling bot modules, injected to avoid circular imports. */
export interface TextRouterDeps {
  processClaim: (ctx: any, code: string) => Promise<void>;
  processQuote: (ctx: any, amount: number, code: string, recipientName: string) => Promise<void>;
}

/**
 * The main `bot.on('text')` state machine: routes incoming free-text messages
 * by session stage (sender name, recipient name, form input, payout details,
 * email input, claim PIN) and by command keywords (send / claim / raw claim
 * code). The largest single handler in the bot.
 */
export function registerTextRouter(bot: Telegraf, deps: TextRouterDeps): void {
  const { processClaim, processQuote } = deps;
  const MAX_USD = Number(process.env.MAX_USD || '2000');
  const SWITCH_PAYOUT_CURRENCY = process.env.SWITCH_CURRENCY || 'NGN';

  function extractUploadFile(ctx: any): ComplianceUploadFile | undefined {
    const document = ctx.message?.document;
    if (document) {
      return {
        fileId: document.file_id,
        fileName: document.file_name,
        mimeType: document.mime_type || 'application/octet-stream',
        fileSize: Number(document.file_size || 0),
      };
    }
    const photos = ctx.message?.photo as Array<{ file_id: string; file_size?: number }> | undefined;
    const photo = photos?.[photos.length - 1];
    if (photo) {
      return {
        fileId: photo.file_id,
        fileName: 'telegram-photo.jpg',
        mimeType: 'image/jpeg',
        fileSize: Number(photo.file_size || 0),
      };
    }
    return undefined;
  }

  async function downloadTelegramFile(ctx: any, fileId: string): Promise<Buffer> {
    const fileLink = await ctx.telegram.getFileLink(fileId);
    const response = await fetch(String(fileLink));
    if (!response.ok) throw new Error(`Telegram file download failed with HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  async function handleComplianceDocumentUpload(ctx: any): Promise<void> {
    const s = await getSession(ctx.chat!.id);
    if (s.stage !== 'awaiting_compliance_document') {
      ctx.reply('Please continue in the bot with the buttons or prompts already shown.');
      return;
    }
    const pending = s.pendingComplianceData;
    if (
      !s.pendingVerificationData
      || !pending?.fullName
      || !pending.dateOfBirth
      || !pending.countryOfResidence
      || !pending.idNumberHash
      || !pending.idNumberLast4
    ) {
      s.stage = 'idle';
      s.pendingComplianceData = undefined;
      await saveSession(ctx.chat!.id, s);
      ctx.reply('Your identity review session expired. Please start the transfer again before paying.');
      return;
    }

    const file = extractUploadFile(ctx);
    if (!file) {
      ctx.reply('Please upload a clear JPEG, PNG, or WebP image of your government ID.');
      return;
    }

    await ctx.reply('Reading your ID document...');
    await ctx.sendChatAction('typing');

    let analysis;
    try {
      analysis = await analyzeIdentityDocumentUpload({
        chatId: ctx.chat!.id,
        fullName: pending.fullName,
        dateOfBirth: pending.dateOfBirth,
        idNumberLast4: pending.idNumberLast4,
        file,
        download: () => downloadTelegramFile(ctx, file.fileId),
      });
    } catch (error) {
      if (error instanceof ComplianceDocumentError) {
        ctx.reply(error.message);
        return;
      }
      console.error('Compliance document upload failed:', error);
      ctx.reply('We could not process that ID image. Please upload a clear JPEG, PNG, or WebP image.');
      return;
    }

    const documentSaved = await saveComplianceDocument(analysis.document);
    if (!documentSaved) {
      ctx.reply('We could not save your ID document review details. Please try again before paying.');
      return;
    }

    const screening = await screenPersonWithOpenSanctions({
      fullName: pending.fullName,
      dateOfBirth: pending.dateOfBirth,
      countryOfResidence: pending.countryOfResidence,
    });
    const topMatch = 'topMatch' in screening ? screening.topMatch : undefined;
    const screeningResult = {
      decision: screening.kind,
      reason: screening.reason,
      topMatch,
      matchCount: 'matches' in screening ? screening.matches.length : 0,
      document: {
        id: analysis.document.id,
        ocrStatus: analysis.document.ocrStatus,
        matchStatus: analysis.matchStatus,
        matchResult: analysis.document.matchResult,
      },
    };
    const documentRiskReason = complianceDocumentRiskReason(analysis);
    const status = screening.kind === 'blocked'
      ? 'blocked'
      : screening.kind === 'clear' && analysis.matchStatus === 'matched'
        ? 'approved'
        : 'pending_review';
    const riskReason = screening.kind === 'blocked'
      ? screening.reason
      : screening.kind !== 'clear'
        ? `opensanctions_${screening.kind}`
        : documentRiskReason;

    const saved = await saveComplianceProfile({
      chatId: ctx.chat!.id,
      fullName: pending.fullName,
      dateOfBirth: pending.dateOfBirth,
      countryOfResidence: pending.countryOfResidence,
      idNumberHash: pending.idNumberHash,
      idNumberLast4: pending.idNumberLast4,
      status,
      riskReason,
      provider: screening.kind === 'not_configured' ? 'manual' : 'opensanctions',
      providerReference: topMatch?.id,
      screeningResult,
      reviewedBy: status === 'approved' ? 'opensanctions+ocr' : undefined,
      reviewedAt: status === 'approved' ? new Date().toISOString() : undefined,
    });
    if (!saved) {
      ctx.reply('We could not save your identity review details. Please try again before paying.');
      return;
    }

    if (status === 'approved') {
      const verified = s.pendingVerificationData;
      s.pendingComplianceData = undefined;
      await finalizeConfirmedPayment(ctx, s, verified);
      return;
    }

    s.stage = 'awaiting_verification';
    s.pendingComplianceData = undefined;
    await saveSession(ctx.chat!.id, s);
    if (status === 'blocked') {
      s.stage = 'idle';
      s.pendingVerificationData = undefined;
      await saveSession(ctx.chat!.id, s);
      ctx.reply('We cannot continue with this transfer because screening found a blocked watchlist match.');
      return;
    }

    ctx.reply('Your identity details and ID document have been submitted for review. We will unlock the payment link once review is approved.');
  }

  bot.on('photo', handleComplianceDocumentUpload);
  bot.on('document', handleComplianceDocumentUpload);

  bot.on('text', async (ctx) => {
    const text = (ctx.message as any).text as string;
    if (!text || text.startsWith('/')) return;

    const normalizedText = text.trim().toLowerCase();
    const rawClaimCodeMatch = text.trim().match(/^(STL-[A-Z0-9]{4,})$/i);
    if (rawClaimCodeMatch) {
      await processClaim(ctx, rawClaimCodeMatch[1].toUpperCase());
      return;
    }

    if (/^(send|send money|send funds|new transfer|start over|restart)$/i.test(normalizedText)) {
      await deleteSession(ctx.chat.id);
      const next = await getSession(ctx.chat.id);
      next.stage = 'idle';
      await showTransferForm(ctx, {});
      return;
    }

    if (/^(claim|claim money|receive|receive money)$/i.test(normalizedText)) {
      await deleteSession(ctx.chat.id);
      const next = await getSession(ctx.chat.id);
      next.stage = 'idle';
      ctx.reply(
        "Paste your claim code and I'll help you choose where the money lands.\n\n" +
        "Example: STL-1A2B3C4D5E6F"
      );
      return;
    }

    const s = await getSession(ctx.chat.id);

    // --- Sender onboarding input ---
    if (s.stage === 'awaiting_sender_name') {
      const senderName = cleanName(text);
      if (!senderName) {
        ctx.reply(await senderNameReply({ previousInputCouldNotBeUsed: true }));
        return;
      }

      s.senderName = senderName;
      const draft = s.pendingIntentData;

      if (draft?.amountUsd && draft.amountUsd > 0 && draft.amountUsd <= MAX_USD) {
        const code = (draft.toCurrency || '').toUpperCase();
        const currency = CURRENCIES[code];
        if (currency && draft.recipientName) {
          s.stage = 'idle';
          s.amountUsd = undefined;
          s.currencyCode = undefined;
          s.country = undefined;
          s.pendingIntentData = undefined;
          await saveSession(ctx.chat!.id, s);
          await processQuote(ctx, draft.amountUsd, code, draft.recipientName);
          return;
        }
        if (currency) {
          s.stage = 'awaiting_recipient_name';
          s.amountUsd = draft.amountUsd;
          s.currencyCode = code;
          s.country = currency.country;
          s.pendingIntentData = { ...draft, toCurrency: code, recipientName: undefined };
          await saveSession(ctx.chat!.id, s);
          ctx.reply(await transferDetailsReply({
            senderName,
            amountUsd: draft.amountUsd,
            country: currency.country,
            missing: ['recipientName'],
          }));
          return;
        }
      }

      s.stage = 'idle';
      await saveSession(ctx.chat!.id, s);
      await showTransferForm(ctx, draft || {});
      return;
    }

    // --- Missing recipient continuation ---
    if (s.stage === 'awaiting_recipient_name' && s.amountUsd && s.currencyCode) {
      const recipientName = cleanName(text);
      if (!recipientName) {
        ctx.reply(await transferDetailsReply({
          amountUsd: s.amountUsd,
          currencyCode: s.currencyCode,
          country: s.country,
          missing: ['recipientName'],
        }));
        return;
      }

      const amount = s.amountUsd;
      const code = s.currencyCode;
      s.stage = 'idle';
      s.amountUsd = undefined;
      s.currencyCode = undefined;
      s.country = undefined;
      s.pendingIntentData = undefined;
      await saveSession(ctx.chat!.id, s);

      await processQuote(ctx, amount, code, recipientName);
      return;
    }

    // --- Inline form input handlers ---
    if (s.stage === 'awaiting_form_amount') {
      const amountMatch = text.match(/\$?\s?(\d+(?:\.\d{1,2})?)/);
      const amount = amountMatch ? parseFloat(amountMatch[1]) : NaN;

      if (isNaN(amount) || amount <= 0 || amount > MAX_USD) {
        ctx.reply(`Please enter a valid amount between $1 and $${MAX_USD}.`);
        return;
      }

      const draft = s.pendingIntentData || {};
      draft.amountUsd = amount;
      s.pendingIntentData = draft;
      s.stage = 'idle';
      await saveSession(ctx.chat!.id, s);

      await updateTransferForm(ctx, draft);
      return;
    }

    if (s.stage === 'awaiting_form_recipient') {
      const recipientName = cleanName(text);
      if (!recipientName) {
        ctx.reply("Please enter a name for the recipient.");
        return;
      }

      const draft = s.pendingIntentData || {};
      draft.recipientName = recipientName;
      s.pendingIntentData = draft;
      s.stage = 'idle';
      await saveSession(ctx.chat!.id, s);

      await updateTransferForm(ctx, draft);
      return;
    }

    // --- Estimate confirmation stage ---
    if (s.stage === 'awaiting_verification' && s.pendingVerificationData) {
      ctx.reply(
        'Use the buttons above to confirm the estimate or change the details.',
        Markup.inlineKeyboard([
          [Markup.button.callback('Confirm estimate', 'confirm_payment')],
          [Markup.button.callback('Change details', 'change_details')],
        ])
      );
      return;
    }

    // --- Compliance identity review for over-threshold crypto transfers ---
    if (s.stage === 'awaiting_compliance_name' && s.pendingVerificationData) {
      const fullName = cleanName(text);
      if (!fullName || fullName.trim().split(/\s+/).length < 2) {
        ctx.reply('Please enter your full legal name, including first and last name.');
        return;
      }

      s.pendingComplianceData = { fullName };
      s.stage = 'awaiting_compliance_dob';
      await saveSession(ctx.chat!.id, s);
      ctx.reply('Enter your date of birth in YYYY-MM-DD format.');
      return;
    }

    if (s.stage === 'awaiting_compliance_dob' && s.pendingVerificationData && s.pendingComplianceData?.fullName) {
      const dateOfBirth = parseDateOfBirth(text);
      if (!dateOfBirth) {
        ctx.reply('Please enter a valid date of birth in YYYY-MM-DD format.');
        return;
      }

      if (!isAdult(dateOfBirth)) {
        await saveComplianceProfile({
          chatId: ctx.chat!.id,
          fullName: s.pendingComplianceData.fullName,
          dateOfBirth,
          countryOfResidence: '',
          idNumberHash: '',
          idNumberLast4: '',
          status: 'blocked',
          riskReason: 'underage',
        });
        s.stage = 'idle';
        s.pendingVerificationData = undefined;
        s.pendingComplianceData = undefined;
        await saveSession(ctx.chat!.id, s);
        ctx.reply('You must be at least 18 to use this payment flow.');
        return;
      }

      s.pendingComplianceData = { ...s.pendingComplianceData, dateOfBirth };
      s.stage = 'awaiting_compliance_country';
      await saveSession(ctx.chat!.id, s);
      ctx.reply('Enter your country of residence as a two-letter country code, for example GB or NG.');
      return;
    }

    if (s.stage === 'awaiting_compliance_country' && s.pendingVerificationData && s.pendingComplianceData?.fullName && s.pendingComplianceData?.dateOfBirth) {
      const countryOfResidence = normalizeCountryCode(text);
      if (!countryOfResidence) {
        ctx.reply('Please enter a valid two-letter country code, for example GB or NG.');
        return;
      }

      if (isRestrictedCountry(countryOfResidence)) {
        await saveComplianceProfile({
          chatId: ctx.chat!.id,
          fullName: s.pendingComplianceData.fullName,
          dateOfBirth: s.pendingComplianceData.dateOfBirth,
          countryOfResidence,
          idNumberHash: '',
          idNumberLast4: '',
          status: 'blocked',
          riskReason: 'restricted_jurisdiction',
        });
        s.stage = 'idle';
        s.pendingVerificationData = undefined;
        s.pendingComplianceData = undefined;
        await saveSession(ctx.chat!.id, s);
        ctx.reply('Settley Send is not supported from that country.');
        return;
      }

      s.pendingComplianceData = { ...s.pendingComplianceData, countryOfResidence };
      s.stage = 'awaiting_compliance_id';
      await saveSession(ctx.chat!.id, s);
      ctx.reply("Enter your government-issued ID number. We'll store a fingerprint, not the raw ID number.");
      return;
    }

    if (
      s.stage === 'awaiting_compliance_id'
      && s.pendingVerificationData
      && s.pendingComplianceData?.fullName
      && s.pendingComplianceData?.dateOfBirth
      && s.pendingComplianceData?.countryOfResidence
    ) {
      const idNumber = text.trim();
      if (idNumber.replace(/\s+/g, '').length < 4) {
        ctx.reply("That doesn't look like a valid ID number. Please try again.");
        return;
      }

      const fingerprint = idNumberFingerprint(idNumber);
      s.pendingComplianceData = {
        ...s.pendingComplianceData,
        ...fingerprint,
      };
      s.stage = 'awaiting_compliance_document';
      await saveSession(ctx.chat!.id, s);
      ctx.reply('Please upload a clear photo or image file of your government ID. We use it to compare the document text against the name and date of birth you provided.');
      return;
    }

    // --- Claim PIN verification (opt-in 2FA) ---
    if (s.stage === 'awaiting_claim_pin' && s.pendingClaimCode) {
      const pin = text.trim();
      const claim = await getClaim(s.pendingClaimCode);
      const expectedPin = claim?.payoutDetails?.claimPin as string | undefined;
      if (pin === expectedPin) {
        s.verifiedClaimPin = s.pendingClaimCode;
        s.stage = 'idle';
        await saveSession(ctx.chat!.id, s);
        await processClaim(ctx, s.pendingClaimCode);
        return;
      } else {
        ctx.reply(
          "That PIN doesn't match. Try again, or ask the sender for the correct PIN.",
          Markup.inlineKeyboard([
            [Markup.button.callback("I don't have a PIN", 'cancel_claim')],
          ])
        );
        return;
      }
    }

    // --- Email delivery input ---
    if (s.stage === 'awaiting_email_input' && s.pendingClaimCode) {
      const email = text.trim();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      const claim = await getClaim(s.pendingClaimCode);

      if (!emailRegex.test(email)) {
        ctx.reply("That doesn't look like a valid email address. Please try again or type /cancel.");
        return;
      }

      const claimCode = s.pendingClaimCode;
      const emailPayload = {
        to: email,
        ...buildClaimEmail({
          claimCode,
          amountUsd: claim?.amountUsd ?? 0,
          senderName: claim?.senderName,
          botUsername: ctx.botInfo.username,
          expectedLocalAmount: claim?.expectedLocalAmount,
          currency: claim?.currency,
        }),
      };

      ctx.reply(`Sending claim code to ${email}...`);

      const success = await sendEmail(emailPayload.to, emailPayload.subject, emailPayload.text, emailPayload.html);

      if (success) {
        await ctx.reply(
          `Email sent to ${email}.\n\n` +
          `You can also copy the link below or send to another email.`,
          Markup.inlineKeyboard([
            [Markup.button.callback('Copy link', 'delivery_link')],
            [Markup.button.callback('Send by email', 'delivery_email')],
            [Markup.button.callback('Done', 'restart')]
          ])
        );
      } else {
        await ctx.reply(`Email delivery failed. Please copy this code manually and send it to your recipient: \`${claimCode}\``);
      }

      if (claim) await updateClaimStatus(claimCode, 'delivering');
      // Return to delivery menu so user can also copy link or send another email
      s.stage = 'awaiting_delivery_choice';
      await saveSession(ctx.chat!.id, s);
      return;
    }

    // --- Payout details input ---
    if (s.stage === 'awaiting_payout_details' && s.pendingClaimCode) {
      const claim = await getClaim(s.pendingClaimCode);
      if (!claim) {
        ctx.reply('Session expired. Please start over with /claim <CODE>.');
        s.stage = 'idle';
        await saveSession(ctx.chat!.id, s);
        return;
      }

      // Expiration check
      if (claim.expiresAt < Date.now()) {
        await updateClaimStatus(s.pendingClaimCode, 'expired');
        ctx.reply("❌ This claim has expired. Please ask the sender to generate a new one.");
        s.stage = 'idle';
        s.pendingClaimCode = undefined;
        await saveSession(ctx.chat!.id, s);
        return;
      }

      const method = s.payoutMethod;
      const input = text.trim();
      let isValid = false;
      let parsedDetails: any = { raw: input };

      // --- PAYOUT VALIDATION ---
      if (method === 'wallet') {
        if (/^0x[a-fA-F0-9]{40}$/.test(input)) {
          isValid = true;
          parsedDetails = { address: input, chain: 'evm' };
        } else {
          ctx.reply("⚠️ That doesn't look like a valid EVM wallet address. Please ensure it starts with 0x and is 42 characters long.\n\nExample: `0x742d35Cc6634C0532925a3b844Bc454e4438f44e`");
          return;
        }
      } else if (method === 'bank') {
        const parts = input.split(/[,\n|]/).map((p) => p.trim()).filter(Boolean);
        let bankName = '';
        let accountNumber = '';
        let accountName = '';
        for (const part of parts) {
          const digits = part.replace(/\D/g, '');
          if (!accountNumber && digits.length >= 8) {
            accountNumber = digits;
          } else if (!bankName) {
            bankName = part;
          } else {
            accountName = accountName ? `${accountName} ${part}` : part;
          }
        }
        if (!bankName || !accountNumber) {
          const m = input.match(/^([^\d]+?)\s+(\d{8,})\s*(.*)$/);
          if (m) {
            bankName = m[1].trim();
            accountNumber = m[2];
            accountName = m[3].trim();
          }
        }
        if (bankName && accountNumber.length >= 8) {
          isValid = true;
          parsedDetails = {
            bank: bankName,
            accountNumber,
            accountName: accountName || '',
          } satisfies ParsedBankDetails;
        } else {
          ctx.reply("⚠️ Please enter your bank name and account number.\n\nExample: `GTBank, 0123456789`");
          return;
        }
      } else if (method === 'mobile_money') {
        if (/^\+?\d{10,15}$/.test(input.replace(/\s/g, ''))) {
          isValid = true;
          parsedDetails = { phoneNumber: input.replace(/\s/g, '') };
        } else {
          ctx.reply("⚠️ That doesn't look like a valid phone number. Please include the country code.\n\nExample: `+254712345678`");
          return;
        }
      } else if (method === 'card') {
        isValid = true;
        parsedDetails = { confirmed: true };
      }

      if (!isValid) return;

      if (method === 'bank') {
        if (!process.env.SWITCH_SERVICE_KEY || !(await supportsPayoutChannel(claim.currency, 'BANK'))) {
          ctx.reply(
            `Bank payout is not currently available for ${claim.currency}.\n\nPlease choose another payout method.`,
            await payoutMethodKeyboard(claim.currency)
          );
          return;
        }

        await ctx.sendChatAction('typing');

        let resolvedName: string | undefined;
        try {
          const lookup = await lookupBankAccount(
            (parsedDetails as ParsedBankDetails).bank,
            (parsedDetails as ParsedBankDetails).accountNumber,
            claim.currency,
          );
          resolvedName = lookup?.name;
        } catch {
          // non-fatal — we'll ask the user to confirm without a name
        }

        s.pendingBankDetails = {
          bank: (parsedDetails as ParsedBankDetails).bank,
          accountNumber: (parsedDetails as ParsedBankDetails).accountNumber,
          accountName: resolvedName || (parsedDetails as ParsedBankDetails).accountName || '',
        };
        s.stage = 'awaiting_bank_confirmation';
        await saveSession(ctx.chat!.id, s);

        const lastFour = (parsedDetails as ParsedBankDetails).accountNumber.slice(-4);
        if (resolvedName) {
          ctx.reply(
            `We found this account:\n\n` +
            `👤 **${resolvedName}**\n` +
            `🏦 ${(parsedDetails as ParsedBankDetails).bank} · ****${lastFour}\n\n` +
            `Is this the right account?`,
            Markup.inlineKeyboard([
              [Markup.button.callback('✅ Yes, send it here', 'confirm_bank_payout')],
              [Markup.button.callback('❌ Re-enter details', 'reenter_bank_details')],
            ])
          );
        } else {
          ctx.reply(
            `We couldn't verify the account name. Please double-check your details:\n\n` +
            `🏦 ${(parsedDetails as ParsedBankDetails).bank} · ****${lastFour}\n\n` +
            `Do you want to proceed or re-enter?`,
            Markup.inlineKeyboard([
              [Markup.button.callback('Proceed anyway', 'confirm_bank_payout')],
              [Markup.button.callback('Re-enter details', 'reenter_bank_details')],
            ])
          );
        }
        return;
      }

      if (method === 'wallet') {
        const payoutLockDetails = {
          ...(claim.payoutDetails || {}),
          ...parsedDetails,
          lockedAt: new Date().toISOString(),
        };
        const locked = await lockClaimForPayout(s.pendingClaimCode, method, payoutLockDetails);
        if (!locked) {
          const latest = await getClaim(s.pendingClaimCode);
          if (latest?.status === 'paying') {
            ctx.reply('⏳ This payout is already in progress. Please wait for confirmation.');
            return;
          }
          ctx.reply('This claim is not available for wallet payout anymore. Please restart the claim flow.');
          s.stage = 'idle';
          s.pendingClaimCode = undefined;
          s.payoutMethod = undefined;
          await saveSession(ctx.chat!.id, s);
          return;
        }
        try {
          const transferPlan = parseWalletTransferPlan(claim.payoutDetails);
          if (transferPlan.length > 1) {
            const payouts = await executeWalletPayoutPlan(claim, parsedDetails.address, transferPlan);
            await updateClaimStatus(s.pendingClaimCode, 'settled', {
              payoutMethod: method,
              payoutDetails: {
                ...(claim.payoutDetails || {}),
                ...parsedDetails,
                txHashes: payouts.map((payout) => payout.txHash).join(','),
                chain: claim.sourceChain,
                tokenSummary: payouts.map((payout) => payout.token).join('+'),
                settledAt: new Date().toISOString(),
              },
            });

            s.stage = 'idle';
            s.pendingClaimCode = undefined;
            s.payoutMethod = undefined;
            await saveSession(ctx.chat!.id, s);

            ctx.reply(
              `✅ **Paid onchain.**\n\n` +
                `$${claim.amountUsd} sent to ${parsedDetails.address.slice(0, 10)}...\n` +
                `Chain: ${chainLabel(claim.sourceChain)}\n` +
                payouts.map((payout) => `${payout.token}: ${txExplorerUrl(payout.chain, payout.txHash)}`).join('\n')
            );
            return;
          }

          const payout = await executeWalletPayout(claim, parsedDetails.address);
          await updateClaimStatus(s.pendingClaimCode, 'settled', {
            payoutMethod: method,
            payoutDetails: {
              ...(claim.payoutDetails || {}),
              ...parsedDetails,
              txHash: payout.txHash,
              chain: payout.chain,
              token: payout.token,
              settledAt: new Date().toISOString(),
            },
          });

          s.stage = 'idle';
          s.pendingClaimCode = undefined;
          s.payoutMethod = undefined;
          await saveSession(ctx.chat!.id, s);

          const txUrl = txExplorerUrl(payout.chain, payout.txHash);
          ctx.reply(
            `✅ **Paid onchain.**\n\n` +
              `$${claim.amountUsd} ${payout.token} sent to ${parsedDetails.address.slice(0, 10)}...\n` +
              `Chain: ${chainLabel(payout.chain)}\n` +
              `Tx: ${txUrl}`
          );
          return;
        } catch (error) {
          console.error('Wallet payout failed:', error);
          // Reset back to 'funded' so the receiver can retry — not a
          // dead-end "contact support" state. Same reset the bank-payout
          // initiation path already does.
          if (s.pendingClaimCode) {
            await updateClaimStatus(s.pendingClaimCode, 'funded', {
              payoutDetails: {
                ...(claim.payoutDetails || {}),
                payoutFailedAt: new Date().toISOString(),
                payoutError: (error as any)?.shortMessage || (error as any)?.message || 'Unknown error',
              },
            });
          }
          s.stage = s.pendingClaimCode ? 'awaiting_recipient_claim' : 'idle';
          s.payoutMethod = undefined;
          await saveSession(ctx.chat!.id, s);
          ctx.reply(
            `The wallet payout didn't go through. Your money is safe — try again, or pick a different way to receive.`,
            await payoutMethodKeyboard(claim.currency)
          );
          return;
        }
      }

      if (method === 'mobile_money') {
        if (!process.env.SWITCH_SERVICE_KEY || !(await supportsPayoutChannel(claim.currency, 'MOBILEMONEY'))) {
          ctx.reply(
            `Mobile money payout is not currently available for ${claim.currency}.\n\nPlease choose another payout method.`,
            await payoutMethodKeyboard(claim.currency)
          );
          return;
        }

        s.pendingMobileMoneyDetails = { phoneNumber: parsedDetails.phoneNumber };
        s.stage = 'awaiting_mobile_money_confirmation';
        await saveSession(ctx.chat!.id, s);

        ctx.reply(
          `Send to this mobile money number?\n\n📱 ${parsedDetails.phoneNumber}\n💰 ${claim.amountUsd} ${claim.currency}`,
          Markup.inlineKeyboard([
            [Markup.button.callback('✅ Yes, send it', 'confirm_mobile_money_payout')],
            [Markup.button.callback('❌ Change number', 'payout_mobile_money')],
          ])
        );
        return;
      }

      if (method === 'card') {
        ctx.reply(
          `Virtual card payouts are not configured in this deployment yet.\n\nPlease choose another payout method.`,
          await payoutMethodKeyboard(claim.currency)
        );
        return;
      }


      ctx.reply('Unsupported payout method. Please choose a payout option again.', await payoutMethodKeyboard(claim.currency));
      return;
    }

    // --- Recipient claim flow (old stage, redirect to buttons) ---
    if (s.stage === 'awaiting_recipient_claim' || s.stage === 'awaiting_mobile_money_confirmation') {
      ctx.reply('Please use the buttons above to confirm or change your payout method.');
      return;
    }

    // --- Sender flow: parse intent ---
    if (!s.senderName) {
      const preSenderIntent = await extractIntent(text, s.pendingIntentData || {});
      s.language = preSenderIntent.language;
      const preSenderDraft = mergeIntentDraft(s.pendingIntentData, preSenderIntent);
      if (preSenderDraft.amountUsd || preSenderDraft.toCurrency || preSenderDraft.recipientName) {
        s.pendingIntentData = preSenderDraft;
      }
      s.stage = 'awaiting_sender_name';
      await saveSession(ctx.chat!.id, s);
      ctx.reply(await senderNameReply({ capturedTransferDraft: preSenderDraft }));
      return;
    }

    await ctx.sendChatAction('typing');
    const intent = await extractIntent(text, s.pendingIntentData || {});
    s.language = intent.language;
    const draft = mergeIntentDraft(s.pendingIntentData, intent);
    s.pendingIntentData = draft;

    if (!draft.amountUsd) {
      await saveSession(ctx.chat!.id, s);
      ctx.reply(intent.greeting || composeMissingDetailsPrompt(draft));
      return;
    }
    if (draft.amountUsd <= 0 || draft.amountUsd > MAX_USD) {
      ctx.reply(`I can help with amounts between $1 and $${fmt(MAX_USD)}. How much would you like to send?`);
      return;
    }
    const code = (draft.toCurrency || '').toUpperCase();
    const currency = CURRENCIES[code];
    if (!currency) {
      if (code) {
        s.pendingIntentData = { ...draft, toCurrency: undefined };
        await saveSession(ctx.chat!.id, s);
        ctx.reply(
          `I can't send to ${code} just yet. Right now I support:\n\n${supportedCurrencyList()}.\n\n` +
            'Want to send to one of those instead?'
        );
      } else {
        ctx.reply(intent.greeting || composeMissingDetailsPrompt(draft));
      }
      return;
    }

    if (!draft.recipientName) {
      s.stage = 'awaiting_recipient_name';
      s.amountUsd = draft.amountUsd;
      s.currencyCode = code;
      s.country = currency.country;
      s.pendingIntentData = { ...draft, toCurrency: code, recipientName: undefined };
      await saveSession(ctx.chat!.id, s);
      ctx.reply(intent.greeting || composeMissingDetailsPrompt(draft));
      return;
    }

    // --- Estimate and payment confirmation flow ---
    s.pendingIntentData = undefined;
    s.stage = 'idle';
    s.amountUsd = undefined;
    s.currencyCode = undefined;
    s.country = undefined;
    await saveSession(ctx.chat!.id, s);
    if (intent.greeting && !intent.needsHelp) {
      await ctx.reply(intent.greeting);
    }
    await processQuote(ctx, draft.amountUsd, code, draft.recipientName);
  });
}
