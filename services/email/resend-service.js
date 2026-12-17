const { Resend } = require('resend');
const { isValidEmail, isSyntheticGuestEmail } = require('../../lib/contact-utils');

const DEFAULT_FROM_EMAIL = 'Cloop <vivek@cloopapp.com>';
const DEFAULT_REPLY_TO = 'vivek@cloopapp.com';
const DEFAULT_SUPPORT_EMAIL = 'vivek@cloopapp.com';
const EMAIL_SEND_TIMEOUT_MS = 8000;

function escapeHtml(text) {
	return String(text || '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function buildGuestIdEmailContent({ name, guestId, isEnglishApp = false }) {
	const safeName = escapeHtml(name || 'Learner');
	const safeGuestId = escapeHtml(guestId);
	const brandName = isEnglishApp ? 'Cloop English' : 'Cloop';
	const safeBrandName = escapeHtml(brandName);
	const loginUrl = isEnglishApp
		? (process.env.ENGLISH_FRONTEND_URL || 'https://english.cloopapp.com').replace(/\/+$/, '')
		: (process.env.FRONTEND_URL || 'https://learn.cloopapp.com').replace(/\/+$/, '');
	const supportEmail = String(process.env.SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();
	const safeSupportEmail = escapeHtml(supportEmail);

	const subject = `Your ${brandName} Guest ID: ${guestId}`;
	const text = [
		`Hi ${name || 'Learner'},`,
		'',
		`Welcome to ${brandName}! Your account is ready.`,
		'',
		`Your Guest ID: ${guestId}`,
		'',
		`You can sign in anytime at ${loginUrl} using your Guest ID, registered email, or phone number.`,
		'',
		`Need help? Reply to this email or write to ${supportEmail}.`,
		'',
		'Happy learning,',
		`Team ${brandName}`,
	].join('\n');

	const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeGuestId} - Your ${safeBrandName} Guest ID</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background-color:#ffffff;border-radius:16px;border:1px solid #e4e4e7;overflow:hidden;">
          <tr>
            <td style="background-color:#09090b;padding:24px 28px;color:#ffffff;">
              <span style="font-size:20px;font-weight:700;letter-spacing:-0.02em;">${safeBrandName}</span>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <h1 style="margin:0 0 12px;font-size:20px;font-weight:700;color:#09090b;">Welcome to ${safeBrandName}, ${safeName}!</h1>
              <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#3f3f46;">
                Your student account is all set. Keep your Guest ID below for instant sign-in anytime:
              </p>
              <div style="background-color:#f4f4f5;border:1px solid #d4d4d8;border-radius:12px;padding:18px;text-align:center;margin:0 0 20px;">
                <div style="font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#71717a;margin-bottom:6px;">
                  Your Guest ID
                </div>
                <div style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:28px;font-weight:800;letter-spacing:0.04em;color:#09090b;">
                  ${safeGuestId}
                </div>
              </div>
              <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#52525b;">
                You can sign in using this <strong>Guest ID</strong>, your <strong>registered email</strong>, or your <strong>phone number</strong>.
              </p>
              <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background-color:#09090b;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 20px;border-radius:10px;">
                Open ${safeBrandName}
              </a>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;border-top:1px solid #f4f4f5;font-size:12px;color:#71717a;line-height:1.5;">
              Need help? Reply directly to this email or contact <a href="mailto:${safeSupportEmail}" style="color:#18181b;font-weight:600;text-decoration:underline;">${safeSupportEmail}</a>.<br />
              If you did not create this account, you can safely ignore this email.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();

	return { subject, text, html };
}

/**
 * Sends the user's Guest ID code via Resend API.
 * Never throws: returns { sent: boolean, messageId?: string, error?: string }.
 */
async function sendGuestIdEmail({ to, name, guestId, isEnglishApp = false }) {
	const apiKey = String(process.env.RESEND_API_KEY || '').trim();
	if (!apiKey) {
		return { sent: false, error: 'Email service is not configured (missing RESEND_API_KEY).' };
	}

	const recipient = String(to || '').trim().toLowerCase();
	if (!isValidEmail(recipient) || isSyntheticGuestEmail(recipient)) {
		return { sent: false, error: 'Recipient email address is invalid.' };
	}

	const from = String(process.env.RESEND_FROM_EMAIL || DEFAULT_FROM_EMAIL).trim();
	const replyTo = String(process.env.RESEND_REPLY_TO || DEFAULT_REPLY_TO).trim();
	const { subject, text, html } = buildGuestIdEmailContent({ name, guestId, isEnglishApp });

	try {
		const resend = new Resend(apiKey);
		const sendOptions = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
			? { signal: AbortSignal.timeout(EMAIL_SEND_TIMEOUT_MS) }
			: undefined;

		const { data, error } = await resend.emails.send(
			{
				from,
				to: recipient,
				...(replyTo ? { replyTo } : {}),
				subject,
				html,
				text,
			},
			sendOptions
		);

		if (error) {
			const errMsg = error.message || 'Resend rejected the email request.';
			console.error('[Resend] Failed sending Guest ID email:', errMsg);
			return { sent: false, error: errMsg };
		}

		console.log(`[Resend] Guest ID email sent to ${recipient} (messageId=${data?.id || 'n/a'})`);
		return { sent: true, messageId: data?.id || null };
	} catch (err) {
		const errMsg = err?.message || 'Unexpected error sending email.';
		console.error('[Resend] Exception sending Guest ID email:', errMsg);
		return { sent: false, error: errMsg };
	}
}

module.exports = {
	sendGuestIdEmail,
	buildGuestIdEmailContent,
};
