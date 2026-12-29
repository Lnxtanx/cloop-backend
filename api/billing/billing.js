/**
 * Razorpay & Pay-As-You-Go Billing Routes
 *
 * Exposes:
 *   - POST /api/create-order (and /api/billing/create-order)
 *   - POST /api/verify-payment (and /api/billing/verify-payment)
 *   - POST /api/billing/payment-failed
 *   - POST /api/billing/webhook
 *   - GET  /api/billing/wallet
 *   - GET  /api/billing/packs
 *   - GET  /api/billing/admin/config
 *   - PUT  /api/billing/admin/settings
 *   - PUT  /api/billing/admin/rates/:id
 *   - PUT  /api/billing/admin/packs/:code
 */

const crypto = require('crypto');
const express = require('express');
const defaultPrisma = require('../../lib/prisma');
const { authenticateToken } = require('../../middleware/auth');
const defaultPricingConfig = require('../../services/billing/pricing-config');
const defaultWalletService = require('../../services/billing/wallet-service');
const defaultRazorpayService = require('../../services/billing/razorpay-service');

function resolveUserId(req) {
  const id = req.user?.user_id ?? req.user?.userId ?? req.user?.id;
  return Number.isFinite(Number(id)) ? parseInt(id, 10) : null;
}

function isTimingSafeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function createBillingAdminGuard() {
  return (req, res, next) => {
    const adminKeyEnv = String(process.env.BILLING_ADMIN_KEY || '').trim();
    const headerKey = String(req.headers['x-billing-admin-key'] || '').trim();
    if (adminKeyEnv && headerKey && isTimingSafeEqual(headerKey, adminKeyEnv)) {
      return next();
    }

    return authenticateToken(req, res, () => {
      const userId = resolveUserId(req);
      const email = String(req.user?.email || '').trim().toLowerCase();
      const allowedIds = String(process.env.ADMIN_USER_IDS || '')
        .split(',')
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n));
      const allowedEmails = String(process.env.ADMIN_EMAILS || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

      if ((userId && allowedIds.includes(userId)) || (email && allowedEmails.includes(email))) {
        return next();
      }
      return res.status(403).json({
        error: 'Billing admin access required. Configure ADMIN_USER_IDS, ADMIN_EMAILS, or X-Billing-Admin-Key.',
      });
    });
  };
}

function createOrderAndVerifyHandlers(deps = {}) {
  const prisma = deps.prisma || defaultPrisma;
  const pricingConfig = deps.pricingConfig || defaultPricingConfig;
  const walletService = deps.walletService || defaultWalletService;
  const razorpayService = deps.razorpayService || defaultRazorpayService;

  const createOrderHandler = async (req, res) => {
    const userId = resolveUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    try {
      const cfg = await pricingConfig.getLivePricingConfig({ prismaClient: prisma });
      const { amount, amount_paise, amount_inr, currency = 'INR', receipt, pack_code, platform } = req.body || {};

      let targetPaise = null;
      let resolvedPackCode = null;
      let resolvedPlatform = platform ? String(platform).trim().toLowerCase() : null;
      let bonusInr = 0;

      if (pack_code) {
        const pack = (cfg.packs || []).find((p) => p.code === String(pack_code).trim() && p.is_active);
        if (!pack) {
          return res.status(400).json({ error: 'Invalid or inactive top-up pack code' });
        }
        targetPaise = pack.amount_paise;
        resolvedPackCode = pack.code;
        bonusInr = pack.bonus_inr || 0;
        if (!resolvedPlatform && pack.platform && pack.platform !== 'all') {
          resolvedPlatform = pack.platform;
        }
      } else if (amount_paise !== undefined || amount !== undefined) {
        targetPaise = Math.round(Number(amount_paise !== undefined ? amount_paise : amount));
      } else if (amount_inr !== undefined) {
        targetPaise = Math.round(Number(amount_inr) * 100);
      }

      if (resolvedPlatform === 'gig') resolvedPlatform = 'bolstar';
      else if (resolvedPlatform === 'graduate' || resolvedPlatform === 'english') resolvedPlatform = 'english_pro';
      else if (!['bolstar', 'english_pro', 'school'].includes(resolvedPlatform)) resolvedPlatform = 'school';

      const minPaise = Math.max(100, cfg.minTopupPaise || 100);
      if (!Number.isFinite(targetPaise) || targetPaise < minPaise) {
        return res.status(400).json({
          error: `Minimum payment amount is ${minPaise} paise (Rs ${(minPaise / 100).toFixed(2)})`,
        });
      }

      // Compute accurate GST & wallet credit breakdown
      const gstInfo = walletService.computeGstBreakdown
        ? walletService.computeGstBreakdown({
            amountPaise: targetPaise,
            bonusInr,
            gstPercent: cfg.gstPercent,
            gstInclusive: cfg.gstInclusive,
          })
        : {
            chargePaise: targetPaise,
            gstPaise: 0,
            gstRate: cfg.gstPercent,
            walletCreditMicroInr: walletService.paiseToMicroInr(targetPaise),
          };

      const orderCurrency = String(currency || 'INR').toUpperCase();
      const finalReceipt = String(
        receipt || `rcpt_u${userId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      ).slice(0, 40);

      const order = await razorpayService.createRazorpayOrder({
        amountPaise: gstInfo.chargePaise,
        currency: orderCurrency,
        receipt: finalReceipt,
        notes: {
          user_id: String(userId),
          platform: resolvedPlatform,
          pack_code: resolvedPackCode || 'custom_topup',
        },
        razorpayClient: deps.razorpayClient || null,
      });

      await prisma.payment_orders.create({
        data: {
          user_id: userId,
          pack_code: resolvedPackCode,
          platform: resolvedPlatform,
          provider: 'razorpay',
          razorpay_order_id: order.order_id,
          receipt: finalReceipt,
          amount_paise: order.amount,
          currency: order.currency,
          wallet_credit_micro_inr: gstInfo.walletCreditMicroInr,
          gst_paise: gstInfo.gstPaise,
          gst_rate_snapshot: gstInfo.gstRate,
          status: 'CREATED',
        },
      });

      const { keyId } = razorpayService.getCredentials();
      return res.status(200).json({
        order_id: order.order_id,
        amount: order.amount,
        currency: order.currency,
        receipt: finalReceipt,
        key_id: keyId || undefined,
        platform: resolvedPlatform,
        pack_code: resolvedPackCode,
        gst_paise: gstInfo.gstPaise,
        gst_percent: gstInfo.gstRate,
        wallet_credit_inr: walletService.microInrToInr(gstInfo.walletCreditMicroInr, 2),
      });
    } catch (err) {
      console.error('[Billing] Create order error:', err);
      const status = err.statusCode === 401 ? 401 : err.statusCode === 400 ? 400 : 500;
      return res.status(status).json({
        error: err.message || 'Failed to create payment order',
        code: err.code || 'ORDER_CREATE_FAILED',
      });
    }
  };

  const verifyPaymentHandler = async (req, res) => {
    const userId = resolveUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        error: 'Missing required fields: razorpay_order_id, razorpay_payment_id, razorpay_signature',
      });
    }

    try {
      const orderRecord = await prisma.payment_orders.findUnique({
        where: { razorpay_order_id: String(razorpay_order_id).trim() },
      });

      if (!orderRecord) {
        return res.status(404).json({ error: 'Payment order not found' });
      }
      if (orderRecord.user_id !== userId) {
        return res.status(403).json({ error: 'Payment order does not belong to this user' });
      }

      const isValid = razorpayService.verifyPaymentSignature({
        orderId: String(razorpay_order_id).trim(),
        paymentId: String(razorpay_payment_id).trim(),
        signature: String(razorpay_signature).trim(),
        keySecret: deps.keySecret || null,
      });

      if (!isValid) {
        await prisma.payment_orders.update({
          where: { id: orderRecord.id },
          data: {
            status: 'SIGNATURE_FAILED',
            razorpay_payment_id: String(razorpay_payment_id).trim(),
            error_code: 'SIGNATURE_MISMATCH',
            error_description: 'HMAC-SHA256 verification failed',
          },
        });
        return res.status(400).json({
          verified: false,
          error: 'Invalid payment signature',
          code: 'SIGNATURE_MISMATCH',
        });
      }

      const cfg = await pricingConfig.getLivePricingConfig({ prismaClient: prisma });
      const creditResult = await walletService.creditWalletTopup({
        userId,
        paymentOrderId: orderRecord.id,
        razorpayOrderId: orderRecord.razorpay_order_id,
        razorpayPaymentId: String(razorpay_payment_id).trim(),
        razorpaySignature: String(razorpay_signature).trim(),
        amountMicroInr: orderRecord.wallet_credit_micro_inr,
        platform: orderRecord.platform || 'school',
        idempotencyKey: `rzp_order_${orderRecord.razorpay_order_id}`,
        metadata: {
          pack_code: orderRecord.pack_code,
          amount_paise: orderRecord.amount_paise,
        },
        prismaClient: prisma,
        liveConfig: cfg,
      });

      if (walletService.sendReceiptEmailOnce) {
        setImmediate(() => {
          walletService.sendReceiptEmailOnce({
            orderRecord: { ...orderRecord, razorpay_payment_id: String(razorpay_payment_id).trim(), verified_at: new Date() },
            razorpayPaymentId: String(razorpay_payment_id).trim(),
            previousBalanceInr: creditResult.previousBalanceInr ?? null,
            newBalanceInr: creditResult.wallet?.balance_inr ?? null,
            prismaClient: prisma,
            liveConfig: cfg,
            emailSender: deps.sendReceiptEmail || undefined,
          }).catch(() => {});
        });
      }

      return res.status(200).json({
        success: true,
        verified: true,
        already_credited: Boolean(creditResult.alreadyCredited),
        order_id: orderRecord.razorpay_order_id,
        payment_id: String(razorpay_payment_id).trim(),
        credited_inr: walletService.microInrToInr(orderRecord.wallet_credit_micro_inr, 2),
        wallet: creditResult.wallet,
      });
    } catch (err) {
      console.error('[Billing] Verify payment error:', err);
      const status = err.statusCode === 401 ? 401 : err.statusCode === 400 ? 400 : 500;
      return res.status(status).json({ error: err.message || 'Payment verification failed' });
    }
  };

  return { createOrderHandler, verifyPaymentHandler };
}

function createOrderAliasRouter(deps = {}) {
  const router = express.Router();
  const { createOrderHandler, verifyPaymentHandler } = createOrderAndVerifyHandlers(deps);
  router.post('/create-order', authenticateToken, createOrderHandler);
  router.post('/verify-payment', authenticateToken, verifyPaymentHandler);
  return router;
}

function createBillingRouter(deps = {}) {
  const router = express.Router();
  const prisma = deps.prisma || defaultPrisma;
  const pricingConfig = deps.pricingConfig || defaultPricingConfig;
  const walletService = deps.walletService || defaultWalletService;
  const razorpayService = deps.razorpayService || defaultRazorpayService;
  const requireBillingAdmin = deps.requireBillingAdmin || createBillingAdminGuard();
  const { createOrderHandler, verifyPaymentHandler } = createOrderAndVerifyHandlers(deps);

  router.post('/create-order', authenticateToken, createOrderHandler);
  router.post('/verify-payment', authenticateToken, verifyPaymentHandler);

  // Record client-side failed checkout attempts for support audit
  router.post('/payment-failed', authenticateToken, async (req, res) => {
    const userId = resolveUserId(req);
    const { razorpay_order_id, error_code, error_description } = req.body || {};
    if (!razorpay_order_id) {
      return res.status(400).json({ error: 'razorpay_order_id is required' });
    }
    try {
      const existing = await prisma.payment_orders.findUnique({
        where: { razorpay_order_id: String(razorpay_order_id).trim() },
      });
      if (!existing || existing.user_id !== userId || existing.status === 'PAID') {
        return res.status(200).json({ updated: false });
      }
      await prisma.payment_orders.update({
        where: { id: existing.id },
        data: {
          status: 'FAILED',
          error_code: error_code ? String(error_code).slice(0, 80) : null,
          error_description: error_description ? String(error_description).slice(0, 500) : null,
        },
      });
      return res.status(200).json({ updated: true });
    } catch (err) {
      console.error('[Billing] payment-failed handler error:', err);
      return res.status(500).json({ error: 'Failed to record payment failure' });
    }
  });

  // Razorpay Webhook safety net
  router.post('/webhook', async (req, res) => {
    const signature = req.headers['x-razorpay-signature'];
    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    if (!razorpayService.verifyWebhookSignature({ rawBody, signature })) {
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    try {
      const event = req.body?.event;
      const paymentEntity = req.body?.payload?.payment?.entity;
      const orderId = paymentEntity?.order_id;

      if (!orderId) return res.status(200).json({ received: true });

      const orderRecord = await prisma.payment_orders.findUnique({
        where: { razorpay_order_id: orderId },
      });
      if (!orderRecord) return res.status(200).json({ received: true });

      if (event === 'payment.captured' && orderRecord.status !== 'PAID') {
        const paidAmount = Number(paymentEntity.amount);
        const paidCurrency = String(paymentEntity.currency || 'INR').toUpperCase();
        if (
          !Number.isFinite(paidAmount) ||
          paidAmount !== Number(orderRecord.amount_paise) ||
          paidCurrency !== String(orderRecord.currency || 'INR').toUpperCase()
        ) {
          console.error(
            `[Billing] Webhook amount/currency mismatch for ${orderRecord.razorpay_order_id}: expected ${orderRecord.amount_paise} ${orderRecord.currency}, got ${paidAmount} ${paidCurrency}`
          );
          await prisma.payment_orders.update({
            where: { id: orderRecord.id },
            data: {
              error_code: 'AMOUNT_MISMATCH',
              error_description: `Expected ${orderRecord.amount_paise} ${orderRecord.currency}, received ${paidAmount} ${paidCurrency}`,
            },
          });
          return res.status(200).json({ received: true, ignored: 'amount_mismatch' });
        }

        const cfg = await pricingConfig.getLivePricingConfig({ prismaClient: prisma });
        const creditResult = await walletService.creditWalletTopup({
          userId: orderRecord.user_id,
          paymentOrderId: orderRecord.id,
          razorpayOrderId: orderRecord.razorpay_order_id,
          razorpayPaymentId: paymentEntity.id,
          amountMicroInr: orderRecord.wallet_credit_micro_inr,
          platform: orderRecord.platform || 'school',
          idempotencyKey: `rzp_order_${orderRecord.razorpay_order_id}`,
          metadata: { source: 'razorpay_webhook', pack_code: orderRecord.pack_code },
          prismaClient: prisma,
          liveConfig: cfg,
        });

        if (walletService.sendReceiptEmailOnce) {
          setImmediate(() => {
            walletService.sendReceiptEmailOnce({
              orderRecord: { ...orderRecord, razorpay_payment_id: paymentEntity.id, verified_at: new Date() },
              razorpayPaymentId: paymentEntity.id,
              previousBalanceInr: creditResult.previousBalanceInr ?? null,
              newBalanceInr: creditResult.wallet?.balance_inr ?? null,
              prismaClient: prisma,
              liveConfig: cfg,
              emailSender: deps.sendReceiptEmail || undefined,
            }).catch(() => {});
          });
        }
      } else if (event === 'payment.failed' && orderRecord.status === 'CREATED') {
        await prisma.payment_orders.update({
          where: { id: orderRecord.id },
          data: {
            status: 'FAILED',
            error_code: paymentEntity.error_code || 'PAYMENT_FAILED',
            error_description: paymentEntity.error_description || null,
          },
        });
      }
      return res.status(200).json({ received: true });
    } catch (err) {
      console.error('[Billing] Webhook processing error:', err);
      return res.status(500).json({ error: 'Webhook processing failed' });
    }
  });

  // GET /api/billing/packs (public tariff & top-up pack info, optional ?platform=bolstar|english_pro|school)
  router.get('/packs', async (req, res) => {
    try {
      const cfg = await pricingConfig.getLivePricingConfig({ prismaClient: prisma });
      const platformPacks = pricingConfig.filterPacksByPlatform
        ? pricingConfig.filterPacksByPlatform(cfg.packs, req.query.platform)
        : cfg.packs;
      return res.status(200).json({
        packs: platformPacks,
        pricing_config: {
          usd_to_inr: cfg.usdToInr,
          target_margin_percent: cfg.targetMarginPercent,
          margin_mode: cfg.marginMode,
          gst_percent: cfg.gstPercent,
          gst_inclusive: cfg.gstInclusive,
          min_topup_paise: cfg.minTopupPaise,
          free_trial_inr: cfg.freeTrialInr,
          rates: cfg.ratesList,
        },
      });
    } catch (err) {
      console.error('[Billing] Packs fetch error:', err);
      return res.status(500).json({ error: 'Failed to load pricing packs' });
    }
  });

  // GET /api/billing/wallet (logged-in user balance + ledger + current DB rates)
  router.get('/wallet', authenticateToken, async (req, res) => {
    const userId = resolveUserId(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });

    try {
      const summary = await walletService.getWalletSummary(
        userId,
        { ledgerLimit: req.query.limit, platform: req.query.platform },
        prisma
      );
      return res.status(200).json(summary);
    } catch (err) {
      console.error('[Billing] Wallet fetch error:', err);
      return res.status(500).json({ error: 'Failed to load wallet summary' });
    }
  });

  // ---------------- Admin Controls (DB FX Rate, Model Token Rates & Margin) ----------------

  router.get('/admin/config', requireBillingAdmin, async (_req, res) => {
    try {
      const cfg = await pricingConfig.getLivePricingConfig({
        forceRefresh: true,
        prismaClient: prisma,
        includeInactivePacks: true,
      });

      const aggregate = await prisma.user_wallets.aggregate({
        _sum: {
          balance_micro_inr: true,
          lifetime_topup_micro_inr: true,
          lifetime_billed_micro_inr: true,
          lifetime_provider_cost_micro_inr: true,
        },
        _count: { user_id: true },
      });

      return res.status(200).json({
        settings: {
          usd_to_inr: cfg.usdToInr,
          target_margin_percent: cfg.targetMarginPercent,
          margin_mode: cfg.marginMode,
          gst_percent: cfg.gstPercent,
          gst_inclusive: cfg.gstInclusive,
          min_topup_paise: cfg.minTopupPaise,
          free_trial_inr: cfg.freeTrialInr,
          min_balance_to_start_inr: cfg.minBalanceToStartInr,
          low_balance_warning_inr: cfg.lowBalanceWarningInr,
          enforce_wallet_balance: cfg.enforceWalletBalance,
          updated_at: cfg.updatedAt,
        },
        rates: cfg.ratesList,
        packs: cfg.packs,
        platform_totals: {
          wallet_users: aggregate._count.user_id || 0,
          total_wallet_balance_inr: walletService.microInrToInr(aggregate._sum.balance_micro_inr || 0n, 2),
          total_topups_inr: walletService.microInrToInr(aggregate._sum.lifetime_topup_micro_inr || 0n, 2),
          total_billed_inr: walletService.microInrToInr(aggregate._sum.lifetime_billed_micro_inr || 0n, 4),
          total_provider_cost_inr: walletService.microInrToInr(aggregate._sum.lifetime_provider_cost_micro_inr || 0n, 4),
        },
      });
    } catch (err) {
      console.error('[BillingAdmin] Config load error:', err);
      return res.status(500).json({ error: 'Failed to load admin billing config' });
    }
  });

  router.put('/admin/settings', requireBillingAdmin, async (req, res) => {
    try {
      const updated = await pricingConfig.updateBillingSettings(
        req.body || {},
        resolveUserId(req),
        prisma
      );
      return res.status(200).json({
        success: true,
        settings: {
          usd_to_inr: updated.usdToInr,
          target_margin_percent: updated.targetMarginPercent,
          margin_mode: updated.marginMode,
          gst_percent: updated.gstPercent,
          gst_inclusive: updated.gstInclusive,
          min_topup_paise: updated.minTopupPaise,
          free_trial_inr: updated.freeTrialInr,
          min_balance_to_start_inr: updated.minBalanceToStartInr,
          low_balance_warning_inr: updated.lowBalanceWarningInr,
          enforce_wallet_balance: updated.enforceWalletBalance,
          updated_at: updated.updatedAt,
        },
      });
    } catch (err) {
      const status = err.statusCode === 400 ? 400 : 500;
      return res.status(status).json({ error: err.message || 'Failed to update settings' });
    }
  });

  router.put('/admin/rates/:id', requireBillingAdmin, async (req, res) => {
    try {
      const rate = await pricingConfig.updateModelPricingRate(req.params.id, req.body || {}, prisma);
      return res.status(200).json({ success: true, rate });
    } catch (err) {
      const status = err.statusCode === 400 ? 400 : 500;
      return res.status(status).json({ error: err.message || 'Failed to update model rate' });
    }
  });

  router.put('/admin/packs/:code', requireBillingAdmin, async (req, res) => {
    try {
      const code = String(req.params.code || '').trim();
      const body = req.body || {};
      const data = {};
      if (body.label !== undefined) data.label = String(body.label).trim();
      if (body.description !== undefined) data.description = String(body.description);
      if (body.amount_paise !== undefined) {
        const paise = parseInt(body.amount_paise, 10);
        if (!Number.isFinite(paise) || paise < 100) {
          return res.status(400).json({ error: 'amount_paise must be >= 100' });
        }
        data.amount_paise = paise;
      }
      if (body.bonus_inr !== undefined) data.bonus_inr = Number(body.bonus_inr);
      if (body.is_active !== undefined) data.is_active = Boolean(body.is_active);
      if (body.sort_order !== undefined) data.sort_order = parseInt(body.sort_order, 10);
      data.updated_at = new Date();

      const updated = await prisma.billing_topup_packs.update({
        where: { code },
        data,
      });
      pricingConfig.invalidatePricingCache();
      return res.status(200).json({ success: true, pack: updated });
    } catch (err) {
      console.error('[BillingAdmin] Pack update error:', err);
      return res.status(500).json({ error: 'Failed to update top-up pack' });
    }
  });

  return router;
}

module.exports = createBillingRouter();
module.exports.createBillingRouter = createBillingRouter;
module.exports.createOrderAliasRouter = createOrderAliasRouter;
module.exports.createBillingAdminGuard = createBillingAdminGuard;
