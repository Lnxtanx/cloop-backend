/**
 * Razorpay Standard Checkout Service
 *
 * Wraps Razorpay order creation and HMAC-SHA256 signature verification cleanly
 * using environment variables (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`).
 */

const crypto = require('crypto');
const Razorpay = require('razorpay');

function getCredentials() {
  return {
    keyId: String(process.env.RAZORPAY_KEY_ID || '').trim(),
    keySecret: String(process.env.RAZORPAY_KEY_SECRET || '').trim(),
    webhookSecret: String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim(),
  };
}

function getRazorpayClient(customClient = null) {
  if (customClient) return customClient;
  const { keyId, keySecret } = getCredentials();
  if (!keyId || !keySecret) {
    const err = new Error('Razorpay credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured');
    err.statusCode = 401;
    err.code = 'RAZORPAY_AUTH_MISSING';
    throw err;
  }
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
}

function mapRazorpayError(err) {
  const httpStatus = err?.statusCode || err?.status || err?.response?.status;
  const rzpCode = err?.error?.code || err?.code;
  const description = err?.error?.description || err?.message || 'Razorpay API request failed';

  if (httpStatus === 401 || rzpCode === 'AUTHENTICATION_ERROR' || rzpCode === 'RAZORPAY_AUTH_MISSING') {
    return Object.assign(new Error(description), { statusCode: 401, code: 'RAZORPAY_AUTH_FAILED' });
  }
  if (httpStatus === 400) {
    return Object.assign(new Error(description), { statusCode: 400, code: rzpCode || 'RAZORPAY_BAD_REQUEST' });
  }
  return Object.assign(new Error(description), { statusCode: 500, code: rzpCode || 'RAZORPAY_API_ERROR' });
}

/**
 * Create a Razorpay order (amount must be >= 100 paise).
 */
async function createRazorpayOrder({
  amountPaise,
  currency = 'INR',
  receipt,
  notes = {},
  razorpayClient = null,
}) {
  const amount = Math.round(Number(amountPaise));
  if (!Number.isFinite(amount) || amount < 100) {
    throw Object.assign(new Error('Minimum order amount is 100 paise (Rs 1.00)'), {
      statusCode: 400,
      code: 'AMOUNT_TOO_SMALL',
    });
  }

  const client = getRazorpayClient(razorpayClient);
  try {
    const order = await client.orders.create({
      amount,
      currency: String(currency || 'INR').toUpperCase(),
      receipt: String(receipt || `cloop_${Date.now()}`).slice(0, 40),
      notes,
    });
    return {
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      receipt: order.receipt,
      status: order.status,
    };
  } catch (err) {
    throw mapRazorpayError(err);
  }
}

/**
 * Constant-time HMAC-SHA256 verification of `order_id + "|" + payment_id`.
 */
function verifyPaymentSignature({ orderId, paymentId, signature, keySecret = null }) {
  const secret = String(keySecret || getCredentials().keySecret || '').trim();
  if (!secret) {
    throw Object.assign(new Error('RAZORPAY_KEY_SECRET is not configured'), {
      statusCode: 401,
      code: 'RAZORPAY_AUTH_MISSING',
    });
  }
  if (!orderId || !paymentId || !signature) {
    return false;
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const providedBuf = Buffer.from(String(signature).trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function verifyWebhookSignature({ rawBody, signature, webhookSecret = null }) {
  const secret = String(webhookSecret || getCredentials().webhookSecret || '').trim();
  if (!secret || !rawBody || !signature) return false;

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(bodyStr)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const providedBuf = Buffer.from(String(signature).trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

module.exports = {
  getCredentials,
  createRazorpayOrder,
  verifyPaymentSignature,
  verifyWebhookSignature,
};
