const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const http = require('node:http');

const { calculateTokenCost } = require('../../ai/providers/telemetry/cost-calculator');
const { getLivePricingConfig, updateBillingSettings } = require('./pricing-config');
const { createRazorpayOrder, verifyPaymentSignature } = require('./razorpay-service');
const {
  inrToMicroInr,
  microInrToInr,
  debitWalletForUsage,
  checkMinimumBalance,
  requireWalletBalance,
} = require('./wallet-service');
const { createBillingRouter, createOrderAliasRouter } = require('../../api/billing/billing');

function requestJson(server, method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} });
          } catch {
            resolve({ status: res.statusCode, body: raw });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('DB FX rate and model rate overrides drive calculateTokenCost dynamically', async () => {
  const settingsRow = {
    id: 1,
    usd_to_inr: '97.0000',
    target_margin_percent: '60.00',
    margin_mode: 'gross_margin',
    gst_percent: '18.00',
    gst_inclusive: true,
    min_topup_paise: 100,
    free_trial_inr: '15.0000',
    min_balance_to_start_inr: '0.5000',
    low_balance_warning_inr: '15.0000',
    enforce_wallet_balance: true,
  };
  const fakePrisma = {
    billing_settings: {
      findUnique: async () => settingsRow,
      upsert: async ({ update }) => Object.assign(settingsRow, update),
    },
    ai_model_pricing_rates: {
      findMany: async () => [
        {
          id: 1,
          provider: 'deepseek',
          model_name: 'deepseek-flash',
          pricing_period: 'peak',
          input_cache_hit_usd_per_1m: '0.010000',
          input_cache_miss_usd_per_1m: '0.500000',
          output_usd_per_1m: '1.500000',
          is_active: true,
        },
      ],
    },
    billing_topup_packs: { findMany: async () => [] },
  };

  const liveCfg = await getLivePricingConfig({ prismaClient: fakePrisma, forceRefresh: true });
  assert.equal(liveCfg.usdToInr, 97);

  const cost = calculateTokenCost({
    provider: 'deepseek',
    modelName: 'deepseek-flash',
    promptTokens: 1_000_000,
    cachedPromptTokens: 0,
    completionTokens: 1_000_000,
    timestamp: '2026-11-25T08:10:00Z', // Peak window
    pricingConfig: liveCfg,
  });

  // Miss: $0.50 + Out: $1.50 = $2.00 USD -> @ Rs 97 = Rs 194.00 -> @ 60% GM (/0.40) = Rs 485.00
  assert.equal(cost.rates_usd_per_1m.input_cache_miss, 0.5);
  assert.equal(cost.rates_usd_per_1m.output, 1.5);
  assert.equal(cost.provider_cost_usd.total, 2);
  assert.equal(cost.provider_cost_inr.total, 194);
  assert.equal(cost.billing_with_margin.charge_inr, 485);

  const updatedCfg = await updateBillingSettings({ usd_to_inr: 99, target_margin_percent: 50 }, 1, fakePrisma);
  assert.equal(updatedCfg.usdToInr, 99);
  assert.equal(updatedCfg.targetMarginPercent, 50);
});

test('Razorpay service validates >= 100 paise, verifies HMAC-SHA256, and handles auth/API errors', async () => {
  await assert.rejects(
    () => createRazorpayOrder({ amountPaise: 99, razorpayClient: { orders: { create: async () => ({}) } } }),
    (err) => err.statusCode === 400
  );

  await assert.rejects(
    () =>
      createRazorpayOrder({
        amountPaise: 500,
        razorpayClient: {
          orders: {
            create: async () => {
              const e = new Error('Authentication failed');
              e.statusCode = 401;
              throw e;
            },
          },
        },
      }),
    (err) => err.statusCode === 401
  );

  const secret = 'test_secret_123456';
  const orderId = 'order_Test123';
  const paymentId = 'pay_Test456';
  const validSig = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');

  assert.equal(verifyPaymentSignature({ orderId, paymentId, signature: validSig, keySecret: secret }), true);
  assert.equal(verifyPaymentSignature({ orderId, paymentId, signature: `${validSig.slice(0, -1)}0`, keySecret: secret }), false);
  assert.equal(verifyPaymentSignature({ orderId: '', paymentId, signature: validSig, keySecret: secret }), false);
});

test('Billing endpoints enforce >=100 paise, reject bad HMAC signatures, and credit wallet idempotently', async () => {
  const jwt = require('jsonwebtoken');
  const secret = process.env.JWT_SECRET || 'your-secret-key';
  const token = jwt.sign({ user_id: 101, email: 'student@test.com' }, secret);

  const orders = new Map();
  const wallets = new Map();
  const ledger = [];
  let nextOrderId = 1;
  let nextLedgerId = 1n;

  const mockPrisma = {
    billing_settings: {
      findUnique: async () => ({
        id: 1,
        usd_to_inr: '92.8000',
        target_margin_percent: '60.00',
        margin_mode: 'gross_margin',
        gst_percent: '18.00',
        gst_inclusive: true,
        min_topup_paise: 100,
        free_trial_inr: '0.0000',
        min_balance_to_start_inr: '0.5000',
        low_balance_warning_inr: '15.0000',
        enforce_wallet_balance: true,
      }),
    },
    ai_model_pricing_rates: { findMany: async () => [] },
    billing_topup_packs: {
      findMany: async () => [
        { id: 1, code: 'monthly_275', label: 'Monthly Pack', amount_paise: 27500, bonus_inr: '0', currency: 'INR', is_active: true, sort_order: 1 },
      ],
    },
    payment_orders: {
      create: async ({ data }) => {
        const rec = { id: nextOrderId++, ...data, created_at: new Date() };
        orders.set(rec.razorpay_order_id, rec);
        return rec;
      },
      findUnique: async ({ where }) => {
        if (where.razorpay_order_id) return orders.get(where.razorpay_order_id) || null;
        return Array.from(orders.values()).find((o) => o.id === where.id) || null;
      },
      update: async ({ where, data }) => {
        const existing = Array.from(orders.values()).find((o) => o.id === where.id);
        Object.assign(existing, data);
        return existing;
      },
    },
    user_wallets: {
      findUnique: async ({ where }) => wallets.get(where.user_id) || null,
      create: async ({ data }) => {
        const w = {
          user_id: data.user_id,
          balance_micro_inr: data.balance_micro_inr || 0n,
          lifetime_topup_micro_inr: 0n,
          lifetime_billed_micro_inr: 0n,
          lifetime_provider_cost_micro_inr: 0n,
          trial_claimed: Boolean(data.trial_claimed),
          updated_at: new Date(),
        };
        wallets.set(w.user_id, w);
        return w;
      },
      update: async ({ where, data }) => {
        const w = wallets.get(where.user_id);
        if (data.balance_micro_inr !== undefined) w.balance_micro_inr = data.balance_micro_inr;
        if (data.lifetime_topup_micro_inr?.increment) w.lifetime_topup_micro_inr += data.lifetime_topup_micro_inr.increment;
        if (data.lifetime_billed_micro_inr?.increment) w.lifetime_billed_micro_inr += data.lifetime_billed_micro_inr.increment;
        if (data.lifetime_provider_cost_micro_inr?.increment) w.lifetime_provider_cost_micro_inr += data.lifetime_provider_cost_micro_inr.increment;
        return w;
      },
    },
    wallet_ledger_entries: {
      findUnique: async ({ where }) => ledger.find((e) => e.idempotency_key === where.idempotency_key) || null,
      create: async ({ data }) => {
        const row = { id: nextLedgerId++, ...data, created_at: new Date() };
        ledger.push(row);
        return row;
      },
    },
    $queryRawUnsafe: async (_sql, uid) => [wallets.get(uid)],
    $transaction: async (fn) => fn(mockPrisma),
  };

  const mockRzpClient = {
    orders: {
      create: async (opts) => ({
        id: 'order_mock_275',
        amount: opts.amount,
        currency: opts.currency,
        receipt: opts.receipt,
        status: 'created',
      }),
    },
  };

  const testSecret = 'rzp_unit_test_secret';
  const deps = { prisma: mockPrisma, razorpayClient: mockRzpClient, keySecret: testSecret };

  const app = express();
  app.use(express.json());
  app.use('/api/billing', createBillingRouter(deps));
  app.use('/api', createOrderAliasRouter(deps));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    // 1. Reject < 100 paise
    const badOrder = await requestJson(
      server,
      'POST',
      '/api/create-order',
      { amount: 50 },
      { Authorization: `Bearer ${token}` }
    );
    assert.equal(badOrder.status, 400);

    // 2. Valid pack order
    const okOrder = await requestJson(
      server,
      'POST',
      '/api/create-order',
      { pack_code: 'monthly_275' },
      { Authorization: `Bearer ${token}` }
    );
    assert.equal(okOrder.status, 200);
    assert.equal(okOrder.body.order_id, 'order_mock_275');
    assert.equal(okOrder.body.amount, 27500);

    // 3. Reject missing signature fields
    const missingVerify = await requestJson(
      server,
      'POST',
      '/api/verify-payment',
      { razorpay_order_id: 'order_mock_275' },
      { Authorization: `Bearer ${token}` }
    );
    assert.equal(missingVerify.status, 400);

    // 4. Reject tampered signature and do NOT credit wallet
    const badSig = await requestJson(
      server,
      'POST',
      '/api/verify-payment',
      {
        razorpay_order_id: 'order_mock_275',
        razorpay_payment_id: 'pay_mock_1',
        razorpay_signature: 'deadbeef',
      },
      { Authorization: `Bearer ${token}` }
    );
    assert.equal(badSig.status, 400);
    assert.equal(orders.get('order_mock_275').status, 'SIGNATURE_FAILED');
    assert.equal(wallets.get(101), undefined);

    // 5. Valid signature credits Rs 275 idempotently
    const validSig = crypto
      .createHmac('sha256', testSecret)
      .update('order_mock_275|pay_mock_1')
      .digest('hex');

    const goodVerify = await requestJson(
      server,
      'POST',
      '/api/verify-payment',
      {
        razorpay_order_id: 'order_mock_275',
        razorpay_payment_id: 'pay_mock_1',
        razorpay_signature: validSig,
      },
      { Authorization: `Bearer ${token}` }
    );
    assert.equal(goodVerify.status, 200);
    assert.equal(goodVerify.body.verified, true);
    assert.equal(goodVerify.body.wallet.balance_inr, 275);

    // Repeat verification must be idempotent (still 275, not 550)
    const repeatVerify = await requestJson(
      server,
      'POST',
      '/api/verify-payment',
      {
        razorpay_order_id: 'order_mock_275',
        razorpay_payment_id: 'pay_mock_1',
        razorpay_signature: validSig,
      },
      { Authorization: `Bearer ${token}` }
    );
    assert.equal(repeatVerify.status, 200);
    assert.equal(repeatVerify.body.already_credited, true);
    assert.equal(wallets.get(101).balance_micro_inr, inrToMicroInr(275));

    // 6. Debit AI usage cost + 60% margin from wallet
    const cost = calculateTokenCost({
      provider: 'deepseek',
      modelName: 'deepseek-flash',
      promptTokens: 11654,
      cachedPromptTokens: 2432,
      completionTokens: 767,
      timestamp: '2026-11-25T08:10:54Z',
      usdToInr: 92.8,
      targetMargin: 0.6,
    });
    const debit = await debitWalletForUsage({
      userId: 101,
      costBreakdown: cost,
      featureArea: 'tutor-core',
      subFeature: 'dialogue-generator',
      aiTokenLogId: 83041,
      prismaClient: mockPrisma,
    });
    assert.equal(debit.alreadyDebited, false);
    assert.ok(debit.wallet.balance_exact_inr < 275);
    assert.equal(microInrToInr(wallets.get(101).lifetime_provider_cost_micro_inr, 3), Number(cost.provider_cost_inr.total.toFixed(3)));

    // 7. Guard allows user with Rs 274+ balance and blocks user with Rs 0 balance (402)
    const allowCheck = await checkMinimumBalance(101, null, mockPrisma);
    assert.equal(allowCheck.allowed, true);

    wallets.set(202, {
      user_id: 202,
      balance_micro_inr: 0n,
      lifetime_topup_micro_inr: 0n,
      lifetime_billed_micro_inr: 0n,
      lifetime_provider_cost_micro_inr: 0n,
      trial_claimed: true,
    });
    const guard = requireWalletBalance(mockPrisma);
    let statusAssigned = null;
    let jsonBody = null;
    await guard(
      { user: { user_id: 202 } },
      {
        status: (code) => ({
          json: (b) => {
            statusAssigned = code;
            jsonBody = b;
          },
        }),
      },
      () => { throw new Error('Should not call next when balance is 0'); }
    );
    assert.equal(statusAssigned, 402);
    assert.equal(jsonBody.code, 'INSUFFICIENT_BALANCE');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
