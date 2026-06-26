import { Markup, type Telegraf } from 'telegraf';
import { CURRENCIES, supportedCurrencyList } from '../corridors';
import { senderNameReply } from '../llm';
import { getSession, saveSession, deleteSession, deleteSenderKyc, getSenderKyc } from '../state';
import { onboardingKeyboard } from './keyboards';
import { showTransferForm, updateTransferForm } from './transfer-form';

export interface OnboardingDeps {
  processQuote: (ctx: any, amount: number, code: string, recipientName: string) => Promise<void>;
}

/** Wire start, basic commands, role selection, and the inline transfer form. */
export function registerOnboardingHandlers(bot: Telegraf, deps: OnboardingDeps): void {
  const { processQuote } = deps;

  bot.start(async (ctx) => {
    await deleteSession(ctx.chat.id);
    const payload = (ctx as any).startPayload;
    const s = await getSession(ctx.chat.id);

    // Referral tracking: ?start=ref_REF-XXXX — lightweight, no rewards yet.
    // Stored on session so attribution is wired when rewards launch later.
    if (typeof payload === 'string' && payload.startsWith('ref_')) {
      s.referredBy = payload.slice('ref_'.length).toUpperCase();
      await saveSession(ctx.chat.id, s);
    }

    // Receiver onboarding (via deep link)
    if (typeof payload === 'string' && payload.startsWith('claim_')) {
      const code = payload.slice('claim_'.length).toUpperCase();
      ctx.reply(
        "👋 Welcome to Settley Send!\n\n" +
        "Someone sent you money. You choose where it lands: bank where supported, or wallet.\n\n" +
        "Tap below to check the claim and choose your payout.",
        Markup.inlineKeyboard([
          [Markup.button.callback('Claim my money', `claim_btn_${code}`)],
        ])
      );
      return;
    }

    if (payload === 'send') {
      s.stage = 'idle';
      await showTransferForm(ctx, {});
      return;
    }

    // Default onboarding (first-time or no payload)
    ctx.reply(
      "👋 Welcome to Settley Send.\n\n" +
      "Send money without needing the receiver's account number upfront. They choose where it lands when they claim.\n\n" +
      "What would you like to do?",
      onboardingKeyboard()
    );
  });

  bot.command('cancel', async (ctx) => {
    await deleteSession(ctx.chat.id);
    ctx.reply("All cleared. When you're ready, choose what you want to do.", onboardingKeyboard());
  });

  bot.command('currencies', (ctx) => ctx.reply(`I can send dollars to:\n\n${supportedCurrencyList()}.`));

  // GDPR right-to-erasure: delete any stored identity-check data for this chat.
  bot.command('forgetme', async (ctx) => {
    const existing = await getSenderKyc(ctx.chat.id);
    if (!existing) {
      ctx.reply("You don't have any stored identity data with us.");
      return;
    }
    await deleteSenderKyc(ctx.chat.id);
    ctx.reply("Done — we've deleted your stored identity data (name, ID, phone, email). You'll be asked again if you send another transfer over the identity-check threshold.");
  });

  bot.command('help', (ctx) => {
    ctx.reply(
      "I can help you send money to a person, then let them choose bank where supported, or wallet.\n\n" +
      "To send: tap Send money, add your name, then tell me the amount and country.\n" +
      "To claim: tap Claim money and paste your claim code.\n" +
      "To delete any stored identity-check data: /forgetme",
      onboardingKeyboard()
    );
  });

  // ---- Role selection --------------------------------------------------------

  bot.action('role_send', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession((ctx as any).chat.id);
    s.stage = 'idle';
    await showTransferForm(ctx, {});
  });

  // ---- Inline form callbacks ----

  bot.action('form_country', async (ctx) => {
    await ctx.answerCbQuery();
    const buttons: any[][] = [];
    const entries = Object.entries(CURRENCIES);
    for (let i = 0; i < entries.length; i += 2) {
      const row: any[] = [];
      for (let j = i; j < Math.min(i + 2, entries.length); j++) {
        const [code, currency] = entries[j];
        row.push(Markup.button.callback(currency.country, `form_set_country_${code}`));
      }
      buttons.push(row);
    }
    buttons.push([Markup.button.callback('Back', 'form_back')]);
    ctx.reply('Select destination country:', Markup.inlineKeyboard(buttons));
  });

  // A single dynamic handler, not one bot.action() per currency at registration time —
  // CURRENCIES is refreshed live from Switch after startup, so a static per-code
  // registration loop would miss any country added after the bot started.
  bot.action(/^form_set_country_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const code = ctx.match[1];
    if (!CURRENCIES[code]) {
      ctx.reply('That country is no longer available. Please choose another.');
      return;
    }
    const s = await getSession(ctx.chat!.id);
    const draft = s.pendingIntentData || {};
    draft.toCurrency = code;
    s.pendingIntentData = draft;
    await saveSession(ctx.chat!.id, s);

    await updateTransferForm(ctx, draft);
  });

  bot.action('form_amount', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);
    s.stage = 'awaiting_form_amount';
    await saveSession(ctx.chat!.id, s);
    ctx.reply('How much would you like to send (in USD)?\n\nExample: 50');
  });

  bot.action('form_recipient', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);
    s.stage = 'awaiting_form_recipient';
    await saveSession(ctx.chat!.id, s);
    ctx.reply('What\'s the recipient\'s name?\n\nJust their first name or nickname is fine.');
  });

  bot.action('form_back', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);
    const draft = s.pendingIntentData || {};
    s.stage = 'idle';
    await saveSession(ctx.chat!.id, s);

    await updateTransferForm(ctx, draft);
  });

  bot.action('form_submit', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession(ctx.chat!.id);
    const draft = s.pendingIntentData;

    if (!draft?.amountUsd || !draft.toCurrency || !draft.recipientName) {
      ctx.reply('Please fill in all fields first.');
      return;
    }

    const code = draft.toCurrency.toUpperCase();
    const currency = CURRENCIES[code];
    if (!currency) {
      ctx.reply('Invalid currency selected. Please start over.');
      s.pendingIntentData = undefined;
      await saveSession(ctx.chat!.id, s);
      return;
    }

    // Check if sender name is set
    if (!s.senderName) {
      // Transition to sender name prompt, preserving the draft
      s.stage = 'awaiting_sender_name';
      await saveSession(ctx.chat!.id, s);
      ctx.reply(await senderNameReply({ capturedTransferDraft: draft }));
      return;
    }

    // Clear form state
    s.pendingIntentData = undefined;
    s.stage = 'idle';
    await saveSession(ctx.chat!.id, s);

    await processQuote(ctx, draft.amountUsd, code, draft.recipientName);
  });

  bot.action('role_claim', async (ctx) => {
    await ctx.answerCbQuery();
    const s = await getSession((ctx as any).chat.id);
    s.stage = 'idle';
    await saveSession((ctx as any).chat.id, s);
    ctx.reply(
      "Got it! Let's get your funds to you. 🎫\n\n" +
      "Please type your claim code below, or use the command:\n" +
      "`/claim STL-XXXXXXXXXXXX`\n\n" +
      "(The code looks like STL- followed by letters/numbers, e.g., STL-1A2B3C4D5E6F)"
    );
  });

  bot.action('show_currencies', async (ctx) => {
    await ctx.answerCbQuery();
    ctx.reply(`I can send dollars to:\n\n${supportedCurrencyList()}.`);
  });
}
