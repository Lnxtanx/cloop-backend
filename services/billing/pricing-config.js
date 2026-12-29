/**
 * DB-Backed Billing & Token Pricing Config Loader
 *
 * Reads live FX rate (`usd_to_inr`), margin rule (`target_margin_percent`, `margin_mode`),
 * wallet guard settings, top-up packs, and per-model token rates from PostgreSQL with
 * a short in-memory TTL cache so edits take effect immediately without redeploys.
 */

const prisma = require('../../lib/prisma');
const {
  PROVIDER_PRICING,
  DEFAULT_USD_TO_INR,
  DEFAULT_MARGIN_RATE,
} = require('../../ai/providers/telemetry/cost-calculator');

const CACHE_TTL_MS = 30_000;

let cachedSnapshot = null;
let cachedAtMs = 0;

function defaultConfig() {
  return {
    usdToInr: DEFAULT_USD_TO_INR,
    targetMarginPercent: Math.round(DEFAULT_MARGIN_RATE * 100),
    targetMargin: DEFAULT_MARGIN_RATE,
    marginMode: 'gross_margin',
    gstPercent: 18,
    gstInclusive: true,
    minTopupPaise: 100,
    freeTrialInr: 15,
    minBalanceToStartInr: 0.5,
    lowBalanceWarningInr: 15,
    enforceWalletBalance: true,
    rateOverrides: {},
    ratesList: [],
    packs: [],
    source: 'fallback',
    updatedAt: null,
  };
}

function invalidatePricingCache() {
  cachedSnapshot = null;
  cachedAtMs = 0;
}

function buildRateOverrideMap(rateRows = []) {
  const map = {};
  for (const r of rateRows) {
    if (r.is_active === false) continue;
    const key = `${String(r.provider).toLowerCase()}::${String(r.model_name).toLowerCase()}::${String(r.pricing_period).toLowerCase()}`;
    map[key] = {
      inputHit: Number(r.input_cache_hit_usd_per_1m),
      inputMiss: Number(r.input_cache_miss_usd_per_1m),
      output: Number(r.output_usd_per_1m),
    };
  }
  return map;
}

function formatSettings(row) {
  const marginPct = row?.target_margin_percent !== undefined ? Number(row.target_margin_percent) : 60;
  return {
    usdToInr: row?.usd_to_inr !== undefined ? Number(row.usd_to_inr) : DEFAULT_USD_TO_INR,
    targetMarginPercent: marginPct,
    targetMargin: Math.min(0.95, Math.max(0, marginPct / 100)),
    marginMode: row?.margin_mode === 'markup' ? 'markup' : 'gross_margin',
    gstPercent: row?.gst_percent !== undefined ? Number(row.gst_percent) : 18,
    gstInclusive: row?.gst_inclusive !== undefined ? Boolean(row.gst_inclusive) : true,
    minTopupPaise: row?.min_topup_paise ? Math.max(100, Number(row.min_topup_paise)) : 100,
    freeTrialInr: row?.free_trial_inr !== undefined ? Math.max(0, Number(row.free_trial_inr)) : 15,
    minBalanceToStartInr: row?.min_balance_to_start_inr !== undefined ? Math.max(0, Number(row.min_balance_to_start_inr)) : 0.5,
    lowBalanceWarningInr: row?.low_balance_warning_inr !== undefined ? Math.max(0, Number(row.low_balance_warning_inr)) : 15,
    enforceWalletBalance: row?.enforce_wallet_balance !== undefined ? Boolean(row.enforce_wallet_balance) : true,
    updatedByUserId: row?.updated_by_user_id || null,
    updatedAt: row?.updated_at || null,
  };
}

/**
 * Fetch active billing settings, per-model token rates, and top-up packs from PostgreSQL.
 * Falls back cleanly to static defaults if DB is unreachable (e.g., offline unit tests).
 */
async function getLivePricingConfig(options = {}) {
  const prismaClient = options.prismaClient || prisma;
  const forceRefresh = Boolean(options.forceRefresh);
  const canUseCache = !options.prismaClient && !forceRefresh && cachedSnapshot && (Date.now() - cachedAtMs < CACHE_TTL_MS);
  if (canUseCache) return cachedSnapshot;

  try {
    if (!prismaClient?.billing_settings?.findUnique) {
      return defaultConfig();
    }

    const [settingsRow, rateRows, packRows] = await Promise.all([
      prismaClient.billing_settings.findUnique({ where: { id: 1 } }),
      prismaClient.ai_model_pricing_rates?.findMany
        ? prismaClient.ai_model_pricing_rates.findMany({
            orderBy: [{ provider: 'asc' }, { model_name: 'asc' }, { pricing_period: 'asc' }],
          })
        : [],
      prismaClient.billing_topup_packs?.findMany
        ? prismaClient.billing_topup_packs.findMany({
            where: options.includeInactivePacks ? {} : { is_active: true },
            orderBy: [{ sort_order: 'asc' }, { amount_paise: 'asc' }],
          })
        : [],
    ]);

    const settings = formatSettings(settingsRow);
    const snapshot = {
      ...settings,
      rateOverrides: buildRateOverrideMap(rateRows),
      ratesList: (rateRows || []).map((r) => ({
        id: r.id,
        provider: r.provider,
        model_name: r.model_name,
        pricing_period: r.pricing_period,
        input_cache_hit_usd_per_1m: Number(r.input_cache_hit_usd_per_1m),
        input_cache_miss_usd_per_1m: Number(r.input_cache_miss_usd_per_1m),
        output_usd_per_1m: Number(r.output_usd_per_1m),
        is_active: Boolean(r.is_active),
        notes: r.notes || '',
        effective_from: r.effective_from,
        updated_at: r.updated_at,
      })),
      packs: (packRows || []).map((p) => ({
        id: p.id,
        code: p.code,
        label: p.label,
        amount_paise: Number(p.amount_paise),
        amount_inr: Number((Number(p.amount_paise) / 100).toFixed(2)),
        bonus_inr: Number(p.bonus_inr || 0),
        currency: p.currency || 'INR',
        description: p.description || '',
        platform: String(p.platform || 'school').toLowerCase(),
        is_active: Boolean(p.is_active),
        sort_order: Number(p.sort_order || 0),
      })),
      fallbackRates: PROVIDER_PRICING,
      source: 'database',
    };

    if (!options.prismaClient) {
      cachedSnapshot = snapshot;
      cachedAtMs = Date.now();
    }
    return snapshot;
  } catch (err) {
    console.warn('[BillingConfig] Falling back to static pricing defaults:', err.message);
    return defaultConfig();
  }
}

async function updateBillingSettings(patch = {}, adminUserId = null, prismaClient = prisma) {
  const data = {};

  if (patch.usd_to_inr !== undefined) {
    const val = Number(patch.usd_to_inr);
    if (!Number.isFinite(val) || val <= 0 || val > 1000) {
      throw Object.assign(new Error('usd_to_inr must be between 0.01 and 1000'), { statusCode: 400 });
    }
    data.usd_to_inr = val;
  }
  if (patch.target_margin_percent !== undefined) {
    const val = Number(patch.target_margin_percent);
    if (!Number.isFinite(val) || val < 0 || val >= 95) {
      throw Object.assign(new Error('target_margin_percent must be >= 0 and < 95'), { statusCode: 400 });
    }
    data.target_margin_percent = val;
  }
  if (patch.margin_mode !== undefined) {
    if (!['gross_margin', 'markup'].includes(patch.margin_mode)) {
      throw Object.assign(new Error('margin_mode must be gross_margin or markup'), { statusCode: 400 });
    }
    data.margin_mode = patch.margin_mode;
  }
  if (patch.gst_percent !== undefined) {
    const val = Number(patch.gst_percent);
    if (!Number.isFinite(val) || val < 0 || val > 50) {
      throw Object.assign(new Error('gst_percent must be between 0 and 50'), { statusCode: 400 });
    }
    data.gst_percent = val;
  }
  if (patch.gst_inclusive !== undefined) {
    data.gst_inclusive = Boolean(patch.gst_inclusive);
  }
  if (patch.min_topup_paise !== undefined) {
    const val = parseInt(patch.min_topup_paise, 10);
    if (!Number.isFinite(val) || val < 100) {
      throw Object.assign(new Error('min_topup_paise must be at least 100'), { statusCode: 400 });
    }
    data.min_topup_paise = val;
  }
  if (patch.free_trial_inr !== undefined) {
    const val = Number(patch.free_trial_inr);
    if (!Number.isFinite(val) || val < 0 || val > 10000) {
      throw Object.assign(new Error('free_trial_inr must be between 0 and 10000'), { statusCode: 400 });
    }
    data.free_trial_inr = val;
  }
  if (patch.min_balance_to_start_inr !== undefined) {
    const val = Number(patch.min_balance_to_start_inr);
    if (!Number.isFinite(val) || val < 0 || val > 1000) {
      throw Object.assign(new Error('min_balance_to_start_inr must be between 0 and 1000'), { statusCode: 400 });
    }
    data.min_balance_to_start_inr = val;
  }
  if (patch.low_balance_warning_inr !== undefined) {
    const val = Number(patch.low_balance_warning_inr);
    if (!Number.isFinite(val) || val < 0 || val > 10000) {
      throw Object.assign(new Error('low_balance_warning_inr must be between 0 and 10000'), { statusCode: 400 });
    }
    data.low_balance_warning_inr = val;
  }
  if (patch.enforce_wallet_balance !== undefined) {
    data.enforce_wallet_balance = Boolean(patch.enforce_wallet_balance);
  }

  if (Object.keys(data).length === 0) {
    throw Object.assign(new Error('No valid billing settings fields provided'), { statusCode: 400 });
  }

  data.updated_by_user_id = adminUserId ? parseInt(adminUserId, 10) : null;
  data.updated_at = new Date();

  await prismaClient.billing_settings.upsert({
    where: { id: 1 },
    update: data,
    create: { id: 1, ...data },
  });

  invalidatePricingCache();
  return getLivePricingConfig({ forceRefresh: true, prismaClient, includeInactivePacks: true });
}

async function updateModelPricingRate(rateId, patch = {}, prismaClient = prisma) {
  const id = parseInt(rateId, 10);
  if (!Number.isFinite(id) || id <= 0) {
    throw Object.assign(new Error('Valid rate id is required'), { statusCode: 400 });
  }

  const data = {};
  for (const field of ['input_cache_hit_usd_per_1m', 'input_cache_miss_usd_per_1m', 'output_usd_per_1m']) {
    if (patch[field] !== undefined) {
      const val = Number(patch[field]);
      if (!Number.isFinite(val) || val < 0 || val > 1000) {
        throw Object.assign(new Error(`${field} must be between 0 and 1000`), { statusCode: 400 });
      }
      data[field] = val;
    }
  }
  if (patch.is_active !== undefined) data.is_active = Boolean(patch.is_active);
  if (patch.notes !== undefined) data.notes = String(patch.notes || '');

  if (Object.keys(data).length === 0) {
    throw Object.assign(new Error('No valid rate fields provided'), { statusCode: 400 });
  }

  data.updated_at = new Date();

  const updated = await prismaClient.ai_model_pricing_rates.update({
    where: { id },
    data,
  });

  invalidatePricingCache();
  return {
    id: updated.id,
    provider: updated.provider,
    model_name: updated.model_name,
    pricing_period: updated.pricing_period,
    input_cache_hit_usd_per_1m: Number(updated.input_cache_hit_usd_per_1m),
    input_cache_miss_usd_per_1m: Number(updated.input_cache_miss_usd_per_1m),
    output_usd_per_1m: Number(updated.output_usd_per_1m),
    is_active: Boolean(updated.is_active),
    notes: updated.notes || '',
    updated_at: updated.updated_at,
  };
}

function filterPacksByPlatform(packs = [], platform = null) {
  const clean = String(platform || '').trim().toLowerCase();
  if (clean === 'all') {
    return [...packs].sort((a, b) => a.amount_paise - b.amount_paise);
  }
  const target = clean === 'bolstar' || clean === 'gig'
    ? 'bolstar'
    : clean === 'english_pro' || clean === 'graduate' || clean === 'english'
    ? 'english_pro'
    : 'school';

  return packs
    .filter((p) => {
      const pPlat = String(p.platform || 'school').toLowerCase();
      return pPlat === 'all' || pPlat === target;
    })
    .sort((a, b) => a.amount_paise - b.amount_paise);
}

module.exports = {
  getLivePricingConfig,
  filterPacksByPlatform,
  updateBillingSettings,
  updateModelPricingRate,
  invalidatePricingCache,
  defaultConfig,
};
