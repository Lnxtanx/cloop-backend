const { Resend } = require('resend');
const { isValidEmail, isSyntheticGuestEmail } = require('../../lib/contact-utils');

const DEFAULT_FROM_EMAIL = 'Cloop <vivek@cloopapp.com>';
const DEFAULT_BILLING_ADDRESS = 'billing@cloopapp.com';
const DEFAULT_REPLY_TO = 'vivek@cloopapp.com';
const DEFAULT_SUPPORT_EMAIL = 'vivek@cloopapp.com';
const DEFAULT_BILLING_ALERT_EMAIL = 'vivek@cloopapp.com';
const EMAIL_SEND_TIMEOUT_MS = 8000;

function escapeHtml(text) {
	return String(text ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function formatInr(amount, digits = 2) {
	const num = Number(amount || 0);
	const sign = num < 0 ? '-' : '';
	return `${sign}₹${Math.abs(num).toFixed(digits)}`;
}

function formatIstDateTime(value) {
	const date = value instanceof Date ? value : new Date(value || Date.now());
	if (Number.isNaN(date.getTime())) return '';
	try {
		return date.toLocaleString('en-IN', {
			timeZone: 'Asia/Kolkata',
			day: '2-digit',
			month: 'short',
			year: 'numeric',
			hour: '2-digit',
			minute: '2-digit',
			hour12: true,
		}) + ' IST';
	} catch (_) {
		return date.toISOString();
	}
}

function normalizePlatform(platform, isEnglishApp = false) {
	const raw = String(platform || '').trim().toLowerCase();
	if (raw === 'bolstar' || raw === 'gig') return 'bolstar';
	if (raw === 'english_pro' || raw === 'graduate' || raw === 'english') return 'english_pro';
	if (raw === 'school') return 'school';
	return isEnglishApp ? 'english_pro' : 'school';
}

function getBrandConfig(platform, isEnglishApp = false) {
	const key = normalizePlatform(platform, isEnglishApp);
	const defaultBillingEmail = String(process.env.RESEND_BILLING_FROM_EMAIL || '').trim();
	const defaultFrom = String(process.env.RESEND_FROM_EMAIL || DEFAULT_FROM_EMAIL).trim();
	const supportEmail = String(process.env.SUPPORT_EMAIL || DEFAULT_SUPPORT_EMAIL).trim();

	if (key === 'bolstar') {
		const frontendUrl = String(process.env.BOLSTAR_FRONTEND_URL || 'https://bolstar.cloopapp.com').replace(/\/+$/, '');
		return {
			key: 'bolstar',
			brandName: 'BolStar',
			accentColor: '#38B6FF',
			headerBg: '#0B0F19',
			frontendUrl,
			billingUrl: `${frontendUrl}/billing`,
			from: defaultFrom,
			billingFrom: String(
				process.env.RESEND_BILLING_FROM_BOLSTAR ||
				defaultBillingEmail ||
				`BolStar Billing <${DEFAULT_BILLING_ADDRESS}>`
			).trim(),
			supportEmail,
		};
	}

	if (key === 'english_pro') {
		const frontendUrl = String(process.env.ENGLISH_FRONTEND_URL || 'https://english.cloopapp.com').replace(/\/+$/, '');
		return {
			key: 'english_pro',
			brandName: 'Cloop English',
			accentColor: '#10b981',
			headerBg: '#0e1612',
			frontendUrl,
			billingUrl: `${frontendUrl}/billing`,
			from: defaultFrom,
			billingFrom: String(
				process.env.RESEND_BILLING_FROM_ENGLISH ||
				defaultBillingEmail ||
				`Cloop English Billing <${DEFAULT_BILLING_ADDRESS}>`
			).trim(),
			supportEmail,
		};
	}

	const frontendUrl = String(process.env.FRONTEND_URL || 'https://learn.cloopapp.com').replace(/\/+$/, '');
	return {
		key: 'school',
		brandName: 'Cloop',
		accentColor: '#7c3aed',
		headerBg: '#09090b',
		frontendUrl,
		billingUrl: `${frontendUrl}/billing`,
		from: defaultFrom,
		billingFrom: String(
			process.env.RESEND_BILLING_FROM_SCHOOL ||
			defaultBillingEmail ||
			`Cloop Billing <${DEFAULT_BILLING_ADDRESS}>`
		).trim(),
		supportEmail,
	};
}

function wrapEmailLayout({ brand, title, bodyHtml }) {
	const safeBrand = escapeHtml(brand.brandName);
	const safeSupport = escapeHtml(brand.supportEmail);
	return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:540px;background-color:#ffffff;border-radius:16px;border:1px solid #e4e4e7;overflow:hidden;">
          <tr>
            <td style="background-color:${brand.headerBg};padding:22px 28px;color:#ffffff;">
              <span style="font-size:20px;font-weight:700;letter-spacing:-0.02em;">${safeBrand}</span>
              <span style="float:right;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.06em;color:${brand.accentColor};margin-top:5px;">Billing</span>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;border-top:1px solid #f4f4f5;font-size:12px;color:#71717a;line-height:1.5;">
              Need help with this payment or your wallet? Reply to this email or write to <a href="mailto:${safeSupport}" style="color:#18181b;font-weight:600;text-decoration:underline;">${safeSupport}</a>.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();
}

async function sendViaResend({ from, to, replyTo, bcc, subject, html, text, label }) {
	const apiKey = String(process.env.RESEND_API_KEY || '').trim();
	if (!apiKey) {
		return { sent: false, error: 'Email service is not configured (missing RESEND_API_KEY).' };
	}

	const recipient = String(to || '').trim().toLowerCase();
	if (!isValidEmail(recipient) || isSyntheticGuestEmail(recipient)) {
		return { sent: false, error: 'Recipient email address is invalid.' };
	}

	const cleanBcc = bcc && isValidEmail(String(bcc).trim().toLowerCase()) && String(bcc).trim().toLowerCase() !== recipient
		? String(bcc).trim().toLowerCase()
		: undefined;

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
				...(cleanBcc ? { bcc: cleanBcc } : {}),
				subject,
				html,
				text,
			},
			sendOptions
		);

		if (error) {
			const errMsg = error.message || 'Resend rejected the email request.';
			console.error(`[Resend] Failed sending ${label}:`, errMsg);
			return { sent: false, error: errMsg };
		}

		console.log(`[Resend] ${label} sent to ${recipient} from ${from} (messageId=${data?.id || 'n/a'})`);
		return { sent: true, messageId: data?.id || null };
	} catch (err) {
		const errMsg = err?.message || 'Unexpected error sending email.';
		console.error(`[Resend] Exception sending ${label}:`, errMsg);
		return { sent: false, error: errMsg };
	}
}

function buildGuestIdEmailContent({ name, guestId, isEnglishApp = false, platform = null }) {
	const brand = getBrandConfig(platform, isEnglishApp);
	const safeName = escapeHtml(name || 'Learner');
	const safeGuestId = escapeHtml(guestId);
	const safeBrandName = escapeHtml(brand.brandName);
	const safeSupportEmail = escapeHtml(brand.supportEmail);

	const subject = `Your ${brand.brandName} Guest ID: ${guestId}`;
	const text = [
		`Hi ${name || 'Learner'},`,
		'',
		`Welcome to ${brand.brandName}! Your account is ready.`,
		'',
		`Your Guest ID: ${guestId}`,
		'',
		`You can sign in anytime at ${brand.frontendUrl} using your Guest ID, registered email, or phone number.`,
		'',
		`Need help? Reply to this email or write to ${brand.supportEmail}.`,
		'',
		'Happy learning,',
		`Team ${brand.brandName}`,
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
            <td style="background-color:${brand.headerBg};padding:24px 28px;color:#ffffff;">
              <span style="font-size:20px;font-weight:700;letter-spacing:-0.02em;">${safeBrandName}</span>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <h1 style="margin:0 0 12px;font-size:20px;font-weight:700;color:#09090b;">Welcome to ${safeBrandName}, ${safeName}!</h1>
              <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#3f3f46;">
                Your account is all set. Keep your Guest ID below for instant sign-in anytime:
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
              <a href="${escapeHtml(brand.frontendUrl)}" style="display:inline-block;background-color:${brand.headerBg};color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 20px;border-radius:10px;">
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

function buildPaymentReceiptContent({
	name,
	platform,
	receipt,
	razorpayOrderId,
	razorpayPaymentId,
	packLabel,
	amountPaidInr,
	baseAmountInr,
	gstPercent = 0,
	gstAmountInr = 0,
	gstInclusive = true,
	creditAddedInr,
	bonusInr = 0,
	previousBalanceInr,
	newBalanceInr,
	paidAt,
}) {
	const brand = getBrandConfig(platform);
	const safeName = escapeHtml(name || 'Learner');
	const dateLabel = formatIstDateTime(paidAt);
	const clearedDues = Number(previousBalanceInr) < 0 ? Math.min(Math.abs(Number(previousBalanceInr)), Number(creditAddedInr)) : 0;
	const itemLabel = packLabel || 'Wallet Top-Up';
	const subject = `Payment receipt · ${formatInr(amountPaidInr)} added to ${brand.brandName}`;

	const textLines = [
		`Hi ${name || 'Learner'},`,
		'',
		`Thank you for your payment! Your ${brand.brandName} wallet top-up is confirmed.`,
		'',
		`Receipt #: ${receipt}`,
		`Date: ${dateLabel}`,
		`Plan / Pack: ${itemLabel}`,
		`Order ID: ${razorpayOrderId}`,
		`Payment ID: ${razorpayPaymentId}`,
		'',
		`Base Amount: ${formatInr(baseAmountInr)}`,
		...(gstAmountInr > 0 ? [`GST (${gstPercent}%${gstInclusive ? ' included' : ''}): ${formatInr(gstAmountInr)}`] : []),
		`Total Paid: ${formatInr(amountPaidInr)}`,
		...(bonusInr > 0 ? [`Bonus Credit: +${formatInr(bonusInr)}`] : []),
		`Wallet Credit Added: ${formatInr(creditAddedInr)}`,
		...(clearedDues > 0 ? [`Previous Pending Usage Adjusted: -${formatInr(clearedDues)}`] : []),
		`Previous Balance: ${formatInr(previousBalanceInr)}`,
		`New Wallet Balance: ${formatInr(newBalanceInr)}`,
		'',
		`Open your wallet: ${brand.billingUrl}`,
		'',
		`Support: ${brand.supportEmail}`,
	];

	const rows = [
		['Receipt #', escapeHtml(receipt)],
		['Date', escapeHtml(dateLabel)],
		['Item', escapeHtml(itemLabel)],
		['Order ID', `<code>${escapeHtml(razorpayOrderId)}</code>`],
		['Payment ID', `<code>${escapeHtml(razorpayPaymentId)}</code>`],
		['Base Amount', formatInr(baseAmountInr)],
		...(gstAmountInr > 0 ? [[`GST (${gstPercent}%${gstInclusive ? ' incl.' : ''})`, formatInr(gstAmountInr)]] : []),
		['Total Paid', `<strong>${formatInr(amountPaidInr)}</strong>`],
		...(bonusInr > 0 ? [['Bonus Credit', `+${formatInr(bonusInr)}`]] : []),
		['Wallet Credit Added', `<strong style="color:#059669;">+${formatInr(creditAddedInr)}</strong>`],
		['Previous Balance', formatInr(previousBalanceInr)],
		['New Balance', `<strong style="color:#09090b;">${formatInr(newBalanceInr)}</strong>`],
	];

	const tableRowsHtml = rows
		.map(
			([k, v]) => `
			<tr>
				<td style="padding:8px 0;border-bottom:1px solid #f4f4f5;font-size:13px;color:#52525b;">${k}</td>
				<td style="padding:8px 0;border-bottom:1px solid #f4f4f5;font-size:13px;color:#18181b;text-align:right;">${v}</td>
			</tr>`
		)
		.join('');

	const duesBannerHtml = clearedDues > 0
		? `<div style="background-color:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:12px 14px;margin:16px 0;font-size:12px;color:#92400e;">
			<strong>Note:</strong> ${formatInr(clearedDues)} from your previous session usage was automatically settled from this top-up.
		   </div>`
		: '';

	const bodyHtml = `
		<h1 style="margin:0 0 8px;font-size:20px;font-weight:700;color:#09090b;">Payment confirmed, ${safeName}!</h1>
		<p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#3f3f46;">
			Your ${escapeHtml(brand.brandName)} wallet has been credited. Keep this email as your payment receipt.
		</p>
		<div style="background-color:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;padding:16px;text-align:center;margin:0 0 18px;">
			<div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#047857;">Wallet Balance Now</div>
			<div style="font-size:28px;font-weight:800;color:#065f46;margin-top:4px;">${formatInr(newBalanceInr)}</div>
		</div>
		${duesBannerHtml}
		<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:8px 0 22px;">
			${tableRowsHtml}
		</table>
		<a href="${escapeHtml(brand.billingUrl)}" style="display:inline-block;background-color:${brand.accentColor};color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:12px 20px;border-radius:10px;">
			View Wallet & Receipts
		</a>
	`;

	return {
		brand,
		subject,
		text: textLines.join('\n'),
		html: wrapEmailLayout({ brand, title: subject, bodyHtml }),
	};
}

function buildBalanceAlertContent({ name, platform, balanceInr, warningThresholdInr, minStartInr, isExhausted }) {
	const brand = getBrandConfig(platform);
	const safeName = escapeHtml(name || 'Learner');
	const isNegative = Number(balanceInr) < 0;
	const recommendedTopup = isNegative
		? Math.ceil(Math.abs(Number(balanceInr)) + Math.max(5, Number(minStartInr || 5)))
		: Math.max(5, Math.ceil(Number(minStartInr || 5)));

	const subject = isExhausted
		? (isNegative
			? `${brand.brandName} wallet overused (${formatInr(balanceInr)}) — top up to continue`
			: `${brand.brandName} wallet exhausted — top up to continue learning`)
		: `Low wallet balance on ${brand.brandName} (${formatInr(balanceInr)} left)`;

	const headline = isExhausted
		? (isNegative ? 'Your wallet balance went below ₹0' : 'Your wallet credits are exhausted')
		: 'Your wallet balance is running low';

	const message = isExhausted
		? (isNegative
			? `Your last session finished with ${formatInr(Math.abs(balanceInr))} pending usage. New sessions are paused until you top up your wallet. We recommend adding at least ${formatInr(recommendedTopup, 0)} so your balance clears dues and stays ready for practice.`
			: `Your ${brand.brandName} wallet balance is ${formatInr(balanceInr)}, which is below the minimum ${formatInr(minStartInr)} needed to start a new AI session. Top up anytime to resume instantly.`)
		: `You have ${formatInr(balanceInr)} remaining in your ${brand.brandName} wallet (below your ${formatInr(warningThresholdInr, 0)} alert threshold). Top up anytime so your practice sessions are never interrupted.`;

	const text = [
		`Hi ${name || 'Learner'},`,
		'',
		headline,
		'',
		message,
		'',
		`Top up now: ${brand.billingUrl}`,
		'',
		`Need help? Reply to this email or write to ${brand.supportEmail}.`,
	].join('\n');

	const bannerBg = isExhausted ? '#fef2f2' : '#fffbeb';
	const bannerBorder = isExhausted ? '#fecaca' : '#fde68a';
	const bannerText = isExhausted ? '#991b1b' : '#92400e';

	const bodyHtml = `
		<h1 style="margin:0 0 8px;font-size:20px;font-weight:700;color:#09090b;">${escapeHtml(headline)}</h1>
		<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#3f3f46;">Hi ${safeName},</p>
		<div style="background-color:${bannerBg};border:1px solid ${bannerBorder};border-radius:12px;padding:16px;text-align:center;margin:0 0 18px;">
			<div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:${bannerText};">Current Wallet Balance</div>
			<div style="font-size:28px;font-weight:800;color:${bannerText};margin-top:4px;">${formatInr(balanceInr)}</div>
		</div>
		<p style="margin:0 0 22px;font-size:14px;line-height:1.6;color:#3f3f46;">${escapeHtml(message)}</p>
		<a href="${escapeHtml(brand.billingUrl)}" style="display:inline-block;background-color:${brand.accentColor};color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:12px 20px;border-radius:10px;">
			Top Up Wallet
		</a>
	`;

	return {
		brand,
		subject,
		text,
		html: wrapEmailLayout({ brand, title: subject, bodyHtml }),
	};
}

/**
 * Sends the user's Guest ID code via Resend API.
 * Never throws: returns { sent: boolean, messageId?: string, error?: string }.
 */
async function sendGuestIdEmail({ to, name, guestId, isEnglishApp = false, platform = null }) {
	const brand = getBrandConfig(platform, isEnglishApp);
	const replyTo = String(process.env.RESEND_REPLY_TO || DEFAULT_REPLY_TO).trim();
	const { subject, text, html } = buildGuestIdEmailContent({ name, guestId, isEnglishApp, platform: brand.key });
	return sendViaResend({
		from: brand.from,
		to,
		replyTo,
		subject,
		html,
		text,
		label: 'Guest ID email',
	});
}

async function sendPaymentReceiptEmail(params) {
	const { brand, subject, text, html } = buildPaymentReceiptContent(params);
	const replyTo = String(process.env.RESEND_REPLY_TO || DEFAULT_REPLY_TO).trim();
	const adminCopy = String(process.env.BILLING_ALERT_EMAIL || DEFAULT_BILLING_ALERT_EMAIL).trim();
	return sendViaResend({
		from: brand.billingFrom,
		to: params.to,
		replyTo,
		bcc: adminCopy || undefined,
		subject,
		html,
		text,
		label: `Payment receipt (${params.receipt})`,
	});
}

async function sendLowBalanceEmail(params) {
	const { brand, subject, text, html } = buildBalanceAlertContent({ ...params, isExhausted: false });
	const replyTo = String(process.env.RESEND_REPLY_TO || DEFAULT_REPLY_TO).trim();
	return sendViaResend({
		from: brand.billingFrom,
		to: params.to,
		replyTo,
		subject,
		html,
		text,
		label: `Low balance alert (${brand.key})`,
	});
}

async function sendQuotaExhaustedEmail(params) {
	const { brand, subject, text, html } = buildBalanceAlertContent({ ...params, isExhausted: true });
	const replyTo = String(process.env.RESEND_REPLY_TO || DEFAULT_REPLY_TO).trim();
	return sendViaResend({
		from: brand.billingFrom,
		to: params.to,
		replyTo,
		subject,
		html,
		text,
		label: `Quota exhausted alert (${brand.key})`,
	});
}

module.exports = {
	normalizePlatform,
	getBrandConfig,
	sendGuestIdEmail,
	buildGuestIdEmailContent,
	sendPaymentReceiptEmail,
	buildPaymentReceiptContent,
	sendLowBalanceEmail,
	sendQuotaExhaustedEmail,
	buildBalanceAlertContent,
};
