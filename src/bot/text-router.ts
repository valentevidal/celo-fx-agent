import { Markup, type Telegraf } from 'telegraf';
import { chainLabel } from '../chains';
import { txExplorerUrl, fmt } from '../format';
import { sendEmail, buildClaimEmail } from '../email';
import { CURRENCIES } from '../corridors';
import {
  cleanName, extractIntent, mergeIntentDraft, composeMissingDetailsPrompt,
  senderNameReply, transferDetailsReply,
} from '../llm';
import { lookupBankAccount, type ParsedBankDetails } from '../switch';
import {
  parseWalletTransferPlan, executeWalletPayout, executeWalletPayoutPlan,
} from '../payout';
import {
  getSession, saveSession, deleteSession, getClaim, updateClaimStatus,
  lockClaimForPayout, saveSenderKyc, saveComplianceProfile, saveComplianceDocument,
} from '../state';
import { showTransferForm, updateTransferForm } from './transfer-form';
import { payoutMethodKeyboard } from './keyboards';
import { finalizeConfirmedPayment } from './payment-flow';
import { scanDocumentAgainstName } from '../identity-scan';
import {
  idNumberFingerprint, isAdult, isRestrictedCountry, normalizeCountryCode, parseDateOfBirth,
} from '../compliance';
import { screenPersonWithOpenSanctions } from '../opensanctions';
import {
  analyzeIdentityDocumentUpload, complianceDocumentRiskReason, ComplianceDocumentError,
  type ComplianceUploadFile,
} from '../compliance-document';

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

    // Extract country from OCR text (more reliable than self-declared)
    const { extractCountryFromOcrText } = await import('../compliance-document');
    const documentCountry = extractCountryFromOcrText(analysis.ocrText);
    
    // Use document country for sanctions screening if available, otherwise fall back to self-declared
    const screeningCountry = documentCountry || pending.countryOfResidence;
    
    // Store document country in pending data for later cross-check
    s.pendingComplianceData = {
      ...pending,
      documentCountry,
    };
    await saveSession(ctx.chat!.id, s);

    const documentSaved = await saveComplianceDocument(analysis.document);
    if (!documentSaved) {
      ctx.reply('We could not save your ID document review details. Please try again before paying.');
      return;
    }

    const screening = await screenPersonWithOpenSanctions({
      fullName: pending.fullName,
      dateOfBirth: pending.dateOfBirth,
      countryOfResidence: screeningCountry,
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
      countryOfResidence: screeningCountry,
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
      if (!verified?.recipientName) {
        ctx.reply('Your identity was approved, but the transfer details are missing. Please start a new transfer.');
        return;
      }
      await finalizeConfirmedPayment(ctx, s, verified, verified.recipientName);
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

    // --- Compliance identity capture (over-threshold transfers) ---
    if (s.stage === 'awaiting_compliance_name' && s.pendingVerificationData) {
      const fullName = cleanName(text);
      if (!fullName || fullName.trim().split(/\s+/).length < 2) {
        ctx.reply('Please enter the full legal name of the sender as it appears on their government ID.');
        return;
      }
      s.pendingComplianceData = { ...(s.pendingComplianceData || {}), fullName };
      s.stage = 'awaiting_compliance_dob';
      await saveSession(ctx.chat!.id, s);
      ctx.reply('Thanks. Now enter the sender date of birth in YYYY-MM-DD format.');
      return;
    }

    if (s.stage === 'awaiting_compliance_dob' && s.pendingVerificationData && s.pendingComplianceData?.fullName) {
      const dob = parseDateOfBirth(text);
      if (!dob) {
        ctx.reply('Please enter the date of birth in YYYY-MM-DD format.');
        return;
      }
      if (!isAdult(dob)) {
        ctx.reply('The sender must be at least 18 years old to continue.');
        return;
      }
      s.pendingComplianceData = { ...s.pendingComplianceData, dateOfBirth: dob };
      s.stage = 'awaiting_compliance_country';
      await saveSession(ctx.chat!.id, s);
      ctx.reply('Now enter the sender country of residence (two-letter country code, e.g. NG, KE, ZA).');
      return;
    }

    if (s.stage === 'awaiting_compliance_country' && s.pendingVerificationData && s.pendingComplianceData?.dateOfBirth) {
      const country = normalizeCountryCode(text.trim());
      if (!country) {
        ctx.reply('Please enter a valid two-letter country code.');
        return;
      }
      if (isRestrictedCountry(country)) {
        ctx.reply('We cannot continue with this transfer because the sender country is restricted.');
        return;
      }
      s.pendingComplianceData = { ...s.pendingComplianceData, countryOfResidence: country };
      s.stage = 'awaiting_compliance_id';
      await saveSession(ctx.chat!.id, s);
      ctx.reply('Now enter the last 4 characters of the sender ID number.');
      return;
    }

    if (s.stage === 'awaiting_compliance_id' && s.pendingVerificationData && s.pendingComplianceData?.countryOfResidence) {
      const idNumber = text.trim().toUpperCase();
      if (idNumber.length < 4) {
        ctx.reply('Please enter at least the last 4 characters of the ID number.');
        return;
      }
      const fingerprint = idNumberFingerprint(idNumber);
      s.pendingComplianceData = {
        ...s.pendingComplianceData,
        idNumberHash: fingerprint.idNumberHash,
        idNumberLast4: fingerprint.idNumberLast4,
      };
      s.stage = 'awaiting_compliance_document';
      await saveSession(ctx.chat!.id, s);
      ctx.reply(
        'Upload a clear photo of the front of the sender government ID (passport, national ID, or driver license). ' +
        'We will OCR it, match the name, and store the review record.'
      );
      return;
    }

    // --- KYC identity capture (crypto transfers over the KYC threshold) ---
    if (s.stage === 'awaiting_kyc_name' && s.pendingVerificationData) {
      const fullName = cleanName(text);
      if (!fullName || fullName.trim().split(/\s+/).length < 2) {
        ctx.reply("Please enter your full legal name (first and last name).");
        return;
      }

      s.pendingKycData = { fullName };
      s.stage = 'awaiting_kyc_dob';
      await saveSession(ctx.chat!.id, s);
      ctx.reply("What's your date of birth? (YYYY-MM-DD format)");
      return;
    }

    if (s.stage === 'awaiting_kyc_dob' && s.pendingVerificationData && s.pendingKycData?.fullName) {
      const dob = text.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
        ctx.reply("Please enter your date of birth in YYYY-MM-DD format. Example: 1990-01-15");
        return;
      }

      s.pendingKycData = { ...s.pendingKycData, dateOfBirth: dob };
      s.stage = 'awaiting_kyc_country';
      await saveSession(ctx.chat!.id, s);
      ctx.reply("What country do you live in?");
      return;
    }

    if (s.stage === 'awaiting_kyc_country' && s.pendingVerificationData && s.pendingKycData?.dateOfBirth) {
      const country = cleanName(text);
      if (!country || country.length < 2) {
        ctx.reply("Please enter a valid country name.");
        return;
      }

      s.pendingKycData = { ...s.pendingKycData, countryOfResidence: country };
      s.stage = 'awaiting_kyc_id';
      await saveSession(ctx.chat!.id, s);
      ctx.reply("Thanks. Now enter your government-issued ID number (passport, national ID, or driver's license).");
      return;
    }

    if (s.stage === 'awaiting_kyc_id' && s.pendingVerificationData && s.pendingKycData?.countryOfResidence) {
      const idNumber = text.trim();
      if (idNumber.length < 4) {
        ctx.reply("That doesn't look like a valid ID number. Please try again.");
        return;
      }

      s.pendingKycData = { ...s.pendingKycData, idNumber };
      s.stage = 'awaiting_kyc_document';
      await saveSession(ctx.chat!.id, s);
      ctx.reply(
        "Now send a clear photo of the front of that ID (passport, national ID, or driver's license) " +
        "so we can confirm it matches the name you gave us."
      );
      return;
    }

    if (s.stage === 'awaiting_kyc_document' && s.pendingVerificationData) {
      ctx.reply("Please send a photo of your ID, not text — tap the attachment icon and choose or take a picture.");
      return;
    }

    if (s.stage === 'awaiting_kyc_phone' && s.pendingVerificationData && s.pendingKycData?.idNumber) {
      const phone = text.trim().replace(/\s/g, '');
      if (!/^\+?\d{10,15}$/.test(phone)) {
        ctx.reply("That doesn't look like a valid phone number. Please include the country code.\n\nExample: `+234****6789`");
        return;
      }

      s.pendingKycData = { ...s.pendingKycData, phone };
      s.stage = 'awaiting_kyc_email';
      await saveSession(ctx.chat!.id, s);
      ctx.reply("What's your email address?");
      return;
    }

    if (s.stage === 'awaiting_kyc_email' && s.pendingVerificationData && s.pendingKycData?.phone) {
      const email = text.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        ctx.reply("That doesn't look like a valid email address. Please try again.");
        return;
      }

      s.pendingKycData = { ...s.pendingKycData, email };
      s.stage = 'awaiting_kyc_wallet';
      await saveSession(ctx.chat!.id, s);
      ctx.reply("Last step — what's the wallet address you'll send from? (We'll screen it against sanctions lists.)");
      return;
    }

    if (s.stage === 'awaiting_kyc_wallet' && s.pendingVerificationData && s.pendingKycData?.email) {
      const walletAddress = text.trim();
      if (walletAddress.length < 20) {
        ctx.reply("That doesn't look like a valid wallet address. Please try again.");
        return;
      }

      s.pendingKycData = { ...s.pendingKycData, walletAddress };

      // Run sanctions screening against the wallet address
      const { screenWalletAddress } = await import('../opensanctions');
      const screeningResult = await screenWalletAddress(walletAddress);
      const fullName = s.pendingKycData.fullName!;
      const dateOfBirth = s.pendingKycData.dateOfBirth!;
      const countryOfResidence = s.pendingKycData.countryOfResidence!;
      const idNumber = s.pendingKycData.idNumber!;
      const idFingerprint = idNumberFingerprint(idNumber);
      const screeningProfileResult = { ...screeningResult };

      if (screeningResult.kind === 'blocked') {
        // Wallet is on sanctions list - block the user
        await saveComplianceProfile({
          chatId: ctx.chat!.id,
          fullName,
          dateOfBirth,
          countryOfResidence,
          idNumberHash: idFingerprint.idNumberHash,
          idNumberLast4: idFingerprint.idNumberLast4,
          status: 'blocked',
          riskReason: screeningResult.reason,
          provider: 'opensanctions',
          providerReference: screeningResult.topMatch?.id,
          screeningResult: screeningProfileResult,
        });
        ctx.reply(
          "We're unable to proceed with this transfer. Your wallet address has been flagged for review. " +
          "Please contact support if you believe this is an error."
        );
        s.stage = 'idle';
        s.pendingKycData = undefined;
        s.pendingVerificationData = undefined;
        await saveSession(ctx.chat!.id, s);
        return;
      }

      if (screeningResult.kind !== 'clear') {
        await saveComplianceProfile({
          chatId: ctx.chat!.id,
          fullName,
          dateOfBirth,
          countryOfResidence,
          idNumberHash: idFingerprint.idNumberHash,
          idNumberLast4: idFingerprint.idNumberLast4,
          status: 'pending_review',
          riskReason: `opensanctions_${screeningResult.kind}`,
          provider: screeningResult.kind === 'not_configured' ? 'manual' : 'opensanctions',
          providerReference: screeningResult.topMatch?.id,
          screeningResult: screeningProfileResult,
        });
        s.stage = 'awaiting_verification';
        await saveSession(ctx.chat!.id, s);
        ctx.reply(
          "We couldn't automatically complete sanctions screening for that wallet. " +
          "Your transfer is paused for manual review before we show a payment link."
        );
        return;
      }

      // Wallet passed screening - save KYC with sanctions_screened flag
      await saveSenderKyc(ctx.chat!.id, {
        fullName: s.pendingKycData.fullName!,
        dateOfBirth: s.pendingKycData.dateOfBirth,
        countryOfResidence: s.pendingKycData.countryOfResidence,
        idNumber: s.pendingKycData.idNumber!,
        phone: s.pendingKycData.phone!,
        email: s.pendingKycData.email!,
        walletAddress: s.pendingKycData.walletAddress,
        documentVerified: s.pendingKycData.documentVerified ?? false,
        sanctionsScreened: true,
      });

      ctx.reply("Identity verified and wallet screened. You're all set!");

      const verified = s.pendingVerificationData;
      const recipientName = verified.recipientName!;
      s.pendingKycData = undefined;
      await finalizeConfirmedPayment(ctx, s, verified, recipientName);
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
      } else if (method === 'airtime') {
        if (/^\+?\d{10,15}$/.test(input.replace(/\s/g, ''))) {
          isValid = true;
          parsedDetails = { phoneNumber: input.replace(/\s/g, '') };
        } else {
          ctx.reply("⚠️ That doesn't look like a valid phone number. Please include the country code.\n\nExample: `+2348123456789`");
          return;
        }
      } else if (method === 'card') {
        isValid = true;
        parsedDetails = { confirmed: true };
      }

      if (!isValid) return;

      if (method === 'bank') {
        if (!process.env.SWITCH_SERVICE_KEY) {
          ctx.reply(
            `Bank payout isn't configured in this deployment.\n\nPlease choose another payout method.`,
            payoutMethodKeyboard()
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
          ctx.reply(
            `The wallet payout didn't go through. Your money is safe — try again, or pick a different way to receive.`,
            payoutMethodKeyboard()
          );
          return;
        }
      }

      if (method === 'airtime' || method === 'card') {
        const bankAvailable = Boolean(process.env.SWITCH_SERVICE_KEY);
        ctx.reply(
          `${method === 'airtime' ? 'Airtime' : 'Virtual card'} payouts are not configured in this deployment yet.\n\n` +
            (bankAvailable
              ? 'Please choose bank or crypto wallet for a live payout.'
              : 'Please choose crypto wallet for a live payout.'),
          payoutMethodKeyboard()
        );
        return;
      }

      ctx.reply('Unsupported payout method. Please choose a payout option again.', payoutMethodKeyboard());
      return;
    }

    // --- Recipient claim flow (old stage, redirect to buttons) ---
    if (s.stage === 'awaiting_recipient_claim') {
      ctx.reply('Please use the buttons above to select your payout method.');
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
        s.stage = 'idle';
        await saveSession(ctx.chat!.id, s);
        ctx.reply(`I can't send to ${code} just yet — let's pick from the live list instead.`);
        await showTransferForm(ctx, { ...draft, toCurrency: undefined });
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

  // --- KYC document photo upload ---
  // The uploaded image is only ever held in memory for the OCR match below —
  // it is never written to disk or Supabase (data minimization).
  bot.on('photo', async (ctx) => {
    const s = await getSession(ctx.chat!.id);
    if (s.stage !== 'awaiting_kyc_document' || !s.pendingKycData?.idNumber) return;

    const photos = (ctx.message as any).photo as Array<{ file_id: string }>;
    const largest = photos[photos.length - 1];
    const fileUrl = await ctx.telegram.getFileLink(largest.file_id);
    const res = await fetch(fileUrl.toString());
    const buffer = Buffer.from(await res.arrayBuffer());

    const attempts = (s.pendingKycData.docAttempts ?? 0) + 1;
    const result = await scanDocumentAgainstName(buffer, s.pendingKycData.fullName!);

    if (result.matched) {
      s.pendingKycData = { ...s.pendingKycData, documentVerified: true };
      s.stage = 'awaiting_kyc_phone';
      await saveSession(ctx.chat!.id, s);
      ctx.reply("Document confirmed ✅. What's your phone number (with country code)?\n\nExample: `+2348123456789`");
      return;
    }

    if (attempts >= 3) {
      s.pendingKycData = { ...s.pendingKycData, documentVerified: false, docAttempts: attempts };
      s.stage = 'awaiting_kyc_phone';
      await saveSession(ctx.chat!.id, s);
      ctx.reply(
        "We couldn't automatically confirm the photo matches your name, so it's been flagged for manual review — that won't block you right now.\n\n" +
        "What's your phone number (with country code)?\n\nExample: `+2348123456789`"
      );
      return;
    }

    s.pendingKycData = { ...s.pendingKycData, docAttempts: attempts };
    await saveSession(ctx.chat!.id, s);
    ctx.reply("That photo doesn't look like it matches the name you gave us. Please send a clear, well-lit photo of the front of your ID.");
  });
}
