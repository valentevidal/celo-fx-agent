import { fmt } from './format';

// Email config (Resend). Read here per the per-module-config convention.
const EMAIL_API_URL = process.env.EMAIL_API_URL || 'https://api.resend.com/emails';
const EMAIL_API_KEY = process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY || '';
const EMAIL_FROM = process.env.EMAIL_FROM || process.env.RESEND_FROM || 'claims@settley.co';

/** POST a transactional email via Resend. Returns false if unconfigured or the send fails. */
export async function sendEmail(to: string, subject: string, text: string, html?: string): Promise<boolean> {
  if (!EMAIL_API_KEY) {
    console.warn('EMAIL_API_KEY not set. Email delivery skipped.');
    return false;
  }
  try {
    const res = await fetch(EMAIL_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${EMAIL_API_KEY}`,
      },
      body: JSON.stringify({ from: EMAIL_FROM, to, subject, text, ...(html ? { html } : {}) }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (error) {
    console.error('Email send error:', error);
    return false;
  }
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Build the branded claim-notification email (subject + text + html). */
export function buildClaimEmail(payload: {
  claimCode: string;
  amountUsd: number;
  senderName?: string;
  botUsername: string;
  expectedLocalAmount?: number;
  currency?: string;
}): { subject: string; text: string; html: string } {
  const senderName = payload.senderName || 'Someone';
  const senderLine = payload.senderName ? `${payload.senderName} sent you` : 'You have received';
  const claimUrl = `https://t.me/${payload.botUsername}?start=claim_${payload.claimCode}`;
  const localLine = payload.expectedLocalAmount && payload.currency
    ? `Estimated local amount: ~${fmt(payload.expectedLocalAmount)} ${payload.currency}\n`
    : '';
  const safeCode = escapeHtml(payload.claimCode);
  const safeSender = escapeHtml(senderName);
  const safeClaimUrl = escapeHtml(claimUrl);
  const localHtml = payload.expectedLocalAmount && payload.currency
    ? `<tr><td style="padding:10px 0;color:#475569;">Estimated local amount</td><td align="right" style="padding:10px 0;color:#0f172a;font-weight:700;">~${fmt(payload.expectedLocalAmount)} ${escapeHtml(payload.currency)}</td></tr>`
    : '';

  const amountLine = payload.expectedLocalAmount && payload.currency
    ? `$${payload.amountUsd} USD (≈ ${fmt(payload.expectedLocalAmount)} ${payload.currency})`
    : `$${payload.amountUsd} USD`;

  return {
    subject: payload.senderName
      ? `${payload.senderName} sent you money — ready to claim`
      : `You have $${payload.amountUsd} waiting — claim it now`,
    text:
      `${senderLine} ${amountLine} through Settley Send.\n\n` +
      `Your claim code: ${payload.claimCode}\n\n` +
      `Open Telegram to collect:\n${claimUrl}\n\n` +
      `You pick where it lands — bank account, airtime, card, or crypto wallet. No fees to claim.`,
    html: `<!doctype html>
<html>
  <body style="margin:0;background:#f0fdf4;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f0fdf4;padding:32px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #d1fae5;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.06);">
            <tr>
              <td style="padding:24px 28px 20px;border-bottom:1px solid #f0fdf4;background:#f9fafb;">
                <img src="https://settleysend.com/assets/settleysend-logo.svg" alt="Settley Send" width="140" style="display:block;max-width:140px;height:auto;" />
              </td>
            </tr>
            <tr>
              <td style="padding:32px 28px 16px;">
                <p style="margin:0 0 10px;color:#0f6b4b;font-size:12px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;">You have money waiting</p>
                <h1 style="margin:0 0 14px;font-size:28px;line-height:1.2;color:#111111;font-weight:800;">${safeSender} sent you ${amountLine}</h1>
                <p style="margin:0;color:#6b7280;font-size:15px;line-height:1.6;">Use your claim code to collect the funds in Telegram. You choose how it's paid out — bank account, airtime, card, or crypto wallet.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:8px 28px 24px;">
                <div style="background:#ecfdf5;border:1.5px solid #6ee7b7;border-radius:12px;padding:22px;text-align:center;">
                  <div style="color:#6b7280;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.1em;margin-bottom:8px;">Your claim code</div>
                  <div style="font-family:SFMono-Regular,Consolas,monospace;font-size:30px;font-weight:900;letter-spacing:.06em;color:#111111;">${safeCode}</div>
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 24px;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-top:1px solid #f0f0f0;border-bottom:1px solid #f0f0f0;font-size:14px;">
                  <tr><td style="padding:11px 0;color:#6b7280;">Amount</td><td align="right" style="padding:11px 0;color:#111111;font-weight:700;">$${payload.amountUsd} USD</td></tr>
                  ${localHtml}
                  <tr><td style="padding:11px 0;color:#6b7280;">Payout options</td><td align="right" style="padding:11px 0;color:#111111;font-weight:700;">Bank · Airtime · Card · Crypto</td></tr>
                  <tr><td style="padding:11px 0;color:#6b7280;">Claim fees</td><td align="right" style="padding:11px 0;color:#0f6b4b;font-weight:700;">None</td></tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:0 28px 32px;">
                <a href="${safeClaimUrl}" style="display:block;background:#0f6b4b;color:#ffffff;text-decoration:none;text-align:center;border-radius:10px;padding:15px 16px;font-weight:800;font-size:15px;letter-spacing:-.01em;">Collect my money in Telegram →</a>
                <p style="margin:16px 0 0;color:#9ca3af;font-size:12px;line-height:1.6;text-align:center;">This link opens Settley Send on Telegram. Your money is held securely until you claim it. No gas required — we cover the transfer fee.</p>
              </td>
            </tr>
            <tr>
              <td style="padding:16px 28px;border-top:1px solid #f0f0f0;background:#f9fafb;">
                <p style="margin:0;color:#9ca3af;font-size:11px;line-height:1.5;text-align:center;">Settley Send — instant cross-border transfers via Telegram. If you didn't expect this, you can safely ignore this email.</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`,
  };
}
