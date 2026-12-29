/**
 * Double-Entry Pay-As-You-Go Wallet Service
 *
 * Uses integer micro-INR (`1 INR = 1,000,000 micro_inr`) inside PostgreSQL
 * transactions with row locking and unique idempotency keys so concurrent AI
 * turns or Razorpay webhook retries never corrupt balances.
 */

const prisma = require('../../lib/prisma');
const { getLivePricingConfig, filterPacksByPlatform } = require('./pricing-config');

const MICRO_INR_PER_INR = 1_000_000;
const MICRO_INR_PER_PAISA = 10_000;

function inrToMicroInr(inr) {
  const n = Number(inr);
  if (!Number.isFinite(n)) return 0n;
  return BigInt(Math.round(n * MICRO_INR_PER_INR));
}

function microInrToInr(microInr, digits = 4) {
  const n = typeof microInr === 'bigint' ? Number(microInr) : Number(microInr || 0);
  return Number((n / MICRO_INR_PER_INR).toFixed(digits));
}

function paiseToMicroInr(paise) {
  const n = Math.max(0, Math.round(Number(paise) || 0));
  return BigInt(n) * BigInt(MICRO_INR_PER_PAISA);
}

function serializeWallet(wallet) {
  return {
    user_id: wallet.user_id,
    balance_inr: microInrToInr(wallet.balance_micro_inr, 2),
    balance_exact_inr: microInrToInr(wallet.balance_micro_inr, 4),
    balance_micro_inr: wallet.balance_micro_inr.toString(),
    lifetime_topup_inr: microInrToInr(wallet.lifetime_topup_micro_inr, 2),
    lifetime_billed_inr: microInrToInr(wallet.lifetime_billed_micro_inr, 4),
    lifetime_provider_cost_inr: microInrToInr(wallet.lifetime_provider_cost_micro_inr, 4),
    trial_claimed: Boolean(wallet.trial_claimed),
    updated_at: wallet.updated_at,
  };
}

function serializeLedgerEntry(entry) {
  return {
    id: entry.id !== undefined && entry.id !== null ? entry.id.toString() : null,
    user_id: entry.user_id,
    entry_type: entry.entry_type,
    amount_inr: microInrToInr(entry.amount_micro_inr, 4),
    balance_after_inr: microInrToInr(entry.balance_after_micro_inr, 4),
    feature_area: entry.feature_area,
    sub_feature: entry.sub_feature,
    provider: entry.provider,
    model_name: entry.model_name,
    pricing_period: entry.pricing_period,
    provider_cost_usd:
      entry.provider_cost_usd_micros !== null && entry.provider_cost_usd_micros !== undefined
        ? Number((Number(entry.provider_cost_usd_micros) / MICRO_INR_PER_INR).toFixed(6))
        : null,
    provider_cost_inr:
      entry.provider_cost_micro_inr !== null && entry.provider_cost_micro_inr !== undefined
        ? microInrToInr(entry.provider_cost_micro_inr, 4)
        : null,
    usd_to_inr_snapshot: entry.usd_to_inr_snapshot !== null ? Number(entry.usd_to_inr_snapshot) : null,
    margin_percent_snapshot: entry.margin_percent_snapshot !== null ? Number(entry.margin_percent_snapshot) : null,
    margin_mode_snapshot: entry.margin_mode_snapshot || null,
    metadata: entry.metadata || null,
    created_at: entry.created_at,
  };
}

async function ensureWalletInTx(tx, userId, freeTrialInr = 0) {
  const uid = parseInt(userId, 10);
  if (!Number.isFinite(uid) || uid <= 0) {
    throw new Error('Valid userId is required for wallet operation');
  }

  let existing = await tx.user_wallets.findUnique({ where: { user_id: uid } });
  if (existing) return existing;

  const grantMicros = inrToMicroInr(Math.max(0, Number(freeTrialInr) || 0));
  const shouldGrantTrial = grantMicros > 0n;

  try {
    const created = await tx.user_wallets.create({
      data: {
        user_id: uid,
        balance_micro_inr: grantMicros,
        trial_claimed: shouldGrantTrial,
      },
    });

    if (shouldGrantTrial) {
      await tx.wallet_ledger_entries.create({
        data: {
          user_id: uid,
          entry_type: 'TRIAL_GRANT',
          amount_micro_inr: grantMicros,
          balance_after_micro_inr: grantMicros,
          feature_area: 'onboarding',
          idempotency_key: `trial_grant_user_${uid}`,
          metadata: { note: 'Welcome trial credit balance' },
        },
      });
    }
    return created;
  } catch (err) {
    // Handle concurrent first creation cleanly
    if (err?.code === 'P2002') {
      return tx.user_wallets.findUnique({ where: { user_id: uid } });
    }
    throw err;
  }
}

async function getOrCreateWallet(userId, prismaClient = prisma, liveConfig = null) {
  const cfg = liveConfig || (await getLivePricingConfig({ prismaClient }));
  const uid = parseInt(userId, 10);
  const existing = await prismaClient.user_wallets.findUnique({ where: { user_id: uid } });
  if (existing) return existing;

  return prismaClient.$transaction((tx) => ensureWalletInTx(tx, uid, cfg.freeTrialInr));
}

async function getWalletSummary(userId, options = {}, prismaClient = prisma) {
  const cfg = options.liveConfig || (await getLivePricingConfig({ prismaClient }));
  const wallet = await getOrCreateWallet(userId, prismaClient, cfg);
  const limit = Math.min(100, Math.max(1, parseInt(options.ledgerLimit, 10) || 25));

  const [ledgerRows, orderRows] = await Promise.all([
    prismaClient.wallet_ledger_entries.findMany({
      where: { user_id: wallet.user_id },
      orderBy: { created_at: 'desc' },
      take: limit,
    }),
    prismaClient.payment_orders.findMany({
      where: { user_id: wallet.user_id },
      orderBy: { created_at: 'desc' },
      take: 20,
    }),
  ]);

  const serializedWallet = serializeWallet(wallet);
  return {
    wallet: {
      ...serializedWallet,
      low_balance: serializedWallet.balance_exact_inr < cfg.lowBalanceWarningInr,
      can_start_ai: !cfg.enforceWalletBalance || serializedWallet.balance_exact_inr >= cfg.minBalanceToStartInr,
    },
    pricing_config: {
      usd_to_inr: cfg.usdToInr,
      target_margin_percent: cfg.targetMarginPercent,
      margin_mode: cfg.marginMode,
      gst_percent: cfg.gstPercent,
      gst_inclusive: cfg.gstInclusive,
      min_topup_paise: cfg.minTopupPaise,
      min_topup_inr: Number((cfg.minTopupPaise / 100).toFixed(2)),
      min_balance_to_start_inr: cfg.minBalanceToStartInr,
      low_balance_warning_inr: cfg.lowBalanceWarningInr,
      enforce_wallet_balance: cfg.enforceWalletBalance,
      rates: cfg.ratesList,
    },
    packs: filterPacksByPlatform ? filterPacksByPlatform(cfg.packs, options.platform) : cfg.packs,
    ledger: ledgerRows.map(serializeLedgerEntry),
    orders: orderRows.map((o) => ({
      id: o.id,
      pack_code: o.pack_code,
      razorpay_order_id: o.razorpay_order_id,
      razorpay_payment_id: o.razorpay_payment_id,
      receipt: o.receipt,
      amount_paise: o.amount_paise,
      amount_inr: Number((o.amount_paise / 100).toFixed(2)),
      wallet_credit_inr: microInrToInr(o.wallet_credit_micro_inr, 2),
      gst_paise: o.gst_paise,
      currency: o.currency,
      status: o.status,
      verified_at: o.verified_at,
      created_at: o.created_at,
    })),
  };
}

/**
 * Idempotently credit wallet on verified Razorpay payment.
 */
async function creditWalletTopup({
  userId,
  paymentOrderId = null,
  razorpayOrderId = null,
  razorpayPaymentId = null,
  razorpaySignature = null,
  amountMicroInr,
  idempotencyKey,
  metadata = null,
  prismaClient = prisma,
  liveConfig = null,
}) {
  const cfg = liveConfig || (await getLivePricingConfig({ prismaClient }));
  const creditMicros = typeof amountMicroInr === 'bigint' ? amountMicroInr : BigInt(Math.max(0, Math.round(Number(amountMicroInr) || 0)));
  if (creditMicros <= 0n) {
    throw Object.assign(new Error('Top-up credit amount must be positive'), { statusCode: 400 });
  }

  return prismaClient.$transaction(async (tx) => {
    const existingLedger = await tx.wallet_ledger_entries.findUnique({
      where: { idempotency_key: idempotencyKey },
    });
    if (existingLedger) {
      const wallet = await ensureWalletInTx(tx, userId, cfg.freeTrialInr);
      return { alreadyCredited: true, wallet: serializeWallet(wallet), ledgerEntry: serializeLedgerEntry(existingLedger) };
    }

    let orderRecord = null;
    if (paymentOrderId || razorpayOrderId) {
      orderRecord = await tx.payment_orders.findUnique({
        where: paymentOrderId ? { id: paymentOrderId } : { razorpay_order_id: razorpayOrderId },
      });
      if (orderRecord && orderRecord.status === 'PAID') {
        const wallet = await ensureWalletInTx(tx, orderRecord.user_id, cfg.freeTrialInr);
        return { alreadyCredited: true, wallet: serializeWallet(wallet) };
      }
      if (orderRecord) {
        await tx.payment_orders.update({
          where: { id: orderRecord.id },
          data: {
            status: 'PAID',
            razorpay_payment_id: razorpayPaymentId || orderRecord.razorpay_payment_id,
            razorpay_signature: razorpaySignature || orderRecord.razorpay_signature,
            verified_at: new Date(),
          },
        });
      }
    }

    await ensureWalletInTx(tx, userId, cfg.freeTrialInr);

    // Row-lock wallet for exact balance calculation
    const locked = await tx.$queryRawUnsafe(
      'SELECT user_id, balance_micro_inr, lifetime_topup_micro_inr, lifetime_billed_micro_inr, lifetime_provider_cost_micro_inr, trial_claimed, updated_at FROM user_wallets WHERE user_id = $1 FOR UPDATE',
      parseInt(userId, 10)
    );
    const currentBalance = BigInt(locked[0].balance_micro_inr);
    const nextBalance = currentBalance + creditMicros;

    const updatedWallet = await tx.user_wallets.update({
      where: { user_id: parseInt(userId, 10) },
      data: {
        balance_micro_inr: nextBalance,
        lifetime_topup_micro_inr: { increment: creditMicros },
        updated_at: new Date(),
      },
    });

    const ledgerEntry = await tx.wallet_ledger_entries.create({
      data: {
        user_id: parseInt(userId, 10),
        entry_type: 'TOPUP',
        amount_micro_inr: creditMicros,
        balance_after_micro_inr: nextBalance,
        feature_area: 'billing',
        sub_feature: 'razorpay_topup',
        payment_order_id: orderRecord ? orderRecord.id : null,
        idempotency_key: idempotencyKey,
        metadata: {
          ...(metadata || {}),
          razorpay_order_id: razorpayOrderId,
          razorpay_payment_id: razorpayPaymentId,
        },
      },
    });

    return {
      alreadyCredited: false,
      wallet: serializeWallet(updatedWallet),
      ledgerEntry: serializeLedgerEntry(ledgerEntry),
    };
  });
}

/**
 * Atomically debit a completed AI call's exact cost + margin from the user's wallet.
 */
async function debitWalletForUsage({
  userId,
  costBreakdown,
  featureArea,
  subFeature = null,
  aiTokenLogId = null,
  idempotencyKey,
  metadata = null,
  prismaClient = prisma,
  liveConfig = null,
}) {
  const uid = parseInt(userId, 10);
  if (!Number.isFinite(uid) || uid <= 0 || !costBreakdown) return null;

  const cfg = liveConfig || (await getLivePricingConfig({ prismaClient }));
  const debitMicros = inrToMicroInr(costBreakdown.billing_with_margin?.charge_inr || 0);
  const providerCostMicroInr = inrToMicroInr(costBreakdown.provider_cost_inr?.total || 0);
  const providerCostUsdMicros = BigInt(costBreakdown.provider_cost_usd?.total_micros || 0);

  if (debitMicros <= 0n) return null;

  const key = idempotencyKey || (aiTokenLogId ? `ai_log_${aiTokenLogId}` : `ai_debit_${uid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);

  return prismaClient.$transaction(async (tx) => {
    const existingLedger = await tx.wallet_ledger_entries.findUnique({
      where: { idempotency_key: key },
    });
    if (existingLedger) {
      return { alreadyDebited: true, ledgerEntry: serializeLedgerEntry(existingLedger) };
    }

    await ensureWalletInTx(tx, uid, cfg.freeTrialInr);

    const locked = await tx.$queryRawUnsafe(
      'SELECT user_id, balance_micro_inr FROM user_wallets WHERE user_id = $1 FOR UPDATE',
      uid
    );
    const currentBalance = BigInt(locked[0].balance_micro_inr);
    const nextBalance = currentBalance - debitMicros;

    const updatedWallet = await tx.user_wallets.update({
      where: { user_id: uid },
      data: {
        balance_micro_inr: nextBalance,
        lifetime_billed_micro_inr: { increment: debitMicros },
        lifetime_provider_cost_micro_inr: { increment: providerCostMicroInr },
        updated_at: new Date(),
      },
    });

    const ledgerEntry = await tx.wallet_ledger_entries.create({
      data: {
        user_id: uid,
        entry_type: 'AI_DEBIT',
        amount_micro_inr: -debitMicros,
        balance_after_micro_inr: nextBalance,
        feature_area: featureArea || 'general',
        sub_feature: subFeature,
        provider: costBreakdown.provider,
        model_name: costBreakdown.model,
        pricing_period: costBreakdown.pricing_period,
        provider_cost_usd_micros: providerCostUsdMicros,
        provider_cost_micro_inr: providerCostMicroInr,
        usd_to_inr_snapshot: costBreakdown.usd_to_inr,
        margin_percent_snapshot: costBreakdown.billing_with_margin.target_margin_percent,
        margin_mode_snapshot: costBreakdown.billing_with_margin.active_mode,
        ai_token_log_id: aiTokenLogId !== null && aiTokenLogId !== undefined ? BigInt(aiTokenLogId) : null,
        idempotency_key: key,
        metadata: {
          ...(metadata || {}),
          tokens: costBreakdown.tokens,
          rates_usd_per_1m: costBreakdown.rates_usd_per_1m,
        },
      },
    });

    return {
      alreadyDebited: false,
      wallet: serializeWallet(updatedWallet),
      ledgerEntry: serializeLedgerEntry(ledgerEntry),
    };
  });
}

async function checkMinimumBalance(userId, reqUser = null, prismaClient = prisma, liveConfig = null) {
  if (reqUser?.is_demo) {
    return { allowed: true, reason: 'demo_exempt' };
  }
  const cfg = liveConfig || (await getLivePricingConfig({ prismaClient }));
  if (!cfg.enforceWalletBalance) {
    return { allowed: true, reason: 'enforcement_disabled' };
  }
  const wallet = await getOrCreateWallet(userId, prismaClient, cfg);
  const balanceInr = microInrToInr(wallet.balance_micro_inr, 4);
  const minRequiredInr = cfg.minBalanceToStartInr;

  if (balanceInr < minRequiredInr) {
    return {
      allowed: false,
      balanceInr: Number(balanceInr.toFixed(2)),
      balanceExactInr: balanceInr,
      minRequiredInr,
    };
  }
  return {
    allowed: true,
    balanceInr: Number(balanceInr.toFixed(2)),
    balanceExactInr: balanceInr,
    minRequiredInr,
  };
}

/**
 * Express middleware gating AI generation endpoints behind minimum wallet balance.
 */
function requireWalletBalance(prismaClient = prisma) {
  return async (req, res, next) => {
    try {
      const userId = req.user?.user_id ?? req.user?.userId ?? req.user?.id;
      if (!userId) return next();

      const check = await checkMinimumBalance(userId, req.user, prismaClient);
      if (!check.allowed) {
        return res.status(402).json({
          error: 'Insufficient pay-as-you-go balance. Please top up your wallet to continue.',
          code: 'INSUFFICIENT_BALANCE',
          balance_inr: check.balanceInr,
          required_inr: check.minRequiredInr,
        });
      }
      req.walletCheck = check;
      return next();
    } catch (err) {
      // Fail-open safely only on unexpected billing read failures? No—log and proceed if DB settings missing.
      console.error('[WalletGuard] Balance check failed:', err.message);
      return next();
    }
  };
}

module.exports = {
  MICRO_INR_PER_INR,
  MICRO_INR_PER_PAISA,
  inrToMicroInr,
  microInrToInr,
  paiseToMicroInr,
  serializeWallet,
  serializeLedgerEntry,
  getOrCreateWallet,
  getWalletSummary,
  creditWalletTopup,
  debitWalletForUsage,
  checkMinimumBalance,
  requireWalletBalance,
};
