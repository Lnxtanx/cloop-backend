/**
 * Provider Token Cost & Margin Calculator
 *
 * Computes authoritative compute cost (USD and INR) and marked-up user billing
 * amounts from raw token usage across DeepSeek and Google Gemini providers.
 *
 * Official Pricing Basis (USD per 1M tokens):
 * - DeepSeek (`api-docs.deepseek.com`):
 *   - Peak hours: Mon-Fri 01:00-04:00 UTC and 06:00-10:00 UTC (excl. holidays)
 *   - Off-peak hours: all other UTC hours + Sat/Sun (exactly 50% of peak rates)
 *   - `deepseek-flash` (DeepSeek-V4.1-Flash):
 *       Peak:     hit $0.006 | miss $0.30 | out $1.20
 *       Off-Peak: hit $0.003 | miss $0.15 | out $0.60
 *   - `deepseek-v4-pro` (DeepSeek-V4-Pro):
 *       Peak:     hit $0.044 | miss $1.32 | out $3.96
 *       Off-Peak: hit $0.022 | miss $0.66 | out $1.98
 *
 * - Google Gemini (`ai.google.dev/gemini-api/docs/pricing`):
 *   - `gemini-3.8-flash` / `gemini-3.7-flash` (Standard tier):
 *       Through 2026-12-31 (intro): hit $0.075 | input $0.75 | out (incl. thinking) $3.75
 *       From 2027-01-01 (standard):  hit $0.15  | input $1.50 | out (incl. thinking) $7.50
 *   - `gemini-2.5-flash`:             hit $0.03  | input $0.30 | out $2.50
 *   - `gemini-3.8-live` / `gemini-3.1-flash-live-preview`:
 *       Audio: input $3.00 | output (incl. thinking) $12.00
 *       Text:  input $0.75 | output $4.50
 */

const ONE_MILLION = 1_000_000;
const DEFAULT_USD_TO_INR = Number(process.env.BILLING_USD_INR) || 92.8;
const DEFAULT_MARGIN_RATE = (() => {
  const envVal = Number(process.env.BILLING_TARGET_MARGIN);
  return Number.isFinite(envVal) && envVal >= 0 && envVal < 1 ? envVal : 0.6;
})();

const GEMINI_STANDARD_CUTOFF_MS = Date.UTC(2027, 0, 1, 0, 0, 0);

const PROVIDER_PRICING = Object.freeze({
  deepseek: Object.freeze({
    'deepseek-flash': Object.freeze({
      canonicalModel: 'deepseek-flash',
      peak: Object.freeze({ inputHit: 0.006, inputMiss: 0.30, output: 1.20 }),
      off_peak: Object.freeze({ inputHit: 0.003, inputMiss: 0.15, output: 0.60 }),
    }),
    'deepseek-v4-pro': Object.freeze({
      canonicalModel: 'deepseek-v4-pro',
      peak: Object.freeze({ inputHit: 0.044, inputMiss: 1.32, output: 3.96 }),
      off_peak: Object.freeze({ inputHit: 0.022, inputMiss: 0.66, output: 1.98 }),
    }),
  }),
  google: Object.freeze({
    'gemini-3.8-flash': Object.freeze({
      canonicalModel: 'gemini-3.8-flash',
      intro: Object.freeze({ inputHit: 0.075, inputMiss: 0.75, output: 3.75 }),
      standard: Object.freeze({ inputHit: 0.15, inputMiss: 1.50, output: 7.50 }),
    }),
    'gemini-2.5-flash': Object.freeze({
      canonicalModel: 'gemini-2.5-flash',
      intro: Object.freeze({ inputHit: 0.03, inputMiss: 0.30, output: 2.50 }),
      standard: Object.freeze({ inputHit: 0.03, inputMiss: 0.30, output: 2.50 }),
    }),
    'gemini-4-live': Object.freeze({
      canonicalModel: 'gemini-4-live',
      audio: Object.freeze({ inputHit: 3.00, inputMiss: 3.00, output: 12.00 }),
      text: Object.freeze({ inputHit: 0.75, inputMiss: 0.75, output: 4.50 }),
    }),
    'gemini-3.8-live': Object.freeze({
      canonicalModel: 'gemini-3.8-live',
      audio: Object.freeze({ inputHit: 3.00, inputMiss: 3.00, output: 12.00 }),
      text: Object.freeze({ inputHit: 0.75, inputMiss: 0.75, output: 4.50 }),
    }),
  }),
});

const MODEL_ALIASES = Object.freeze({
  'deepseek-flash': { provider: 'deepseek', canonical: 'deepseek-flash' },
  'deepseek-v4.1-flash': { provider: 'deepseek', canonical: 'deepseek-flash' },
  'deepseek-v4-flash': { provider: 'deepseek', canonical: 'deepseek-flash' },
  'deepseek-chat': { provider: 'deepseek', canonical: 'deepseek-flash' },
  'deepseek-v3': { provider: 'deepseek', canonical: 'deepseek-flash' },
  'deepseek-v4-pro': { provider: 'deepseek', canonical: 'deepseek-v4-pro' },
  'deepseek-v4': { provider: 'deepseek', canonical: 'deepseek-v4-pro' },
  'deepseek-reasoner': { provider: 'deepseek', canonical: 'deepseek-v4-pro' },
  'gemini-3.8-flash': { provider: 'google', canonical: 'gemini-3.8-flash' },
  'gemini-3.7-flash': { provider: 'google', canonical: 'gemini-3.8-flash' },
  'gemini-2.5-flash': { provider: 'google', canonical: 'gemini-2.5-flash' },
  'gemini-4-live': { provider: 'google', canonical: 'gemini-4-live' },
  'gemini-live-1': { provider: 'google', canonical: 'gemini-4-live' },
  'gemini-3.8-live': { provider: 'google', canonical: 'gemini-3.8-live' },
  'gemini-3.1-flash-live-preview': { provider: 'google', canonical: 'gemini-3.8-live' },
});

function nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function roundUsd(value) {
  return Number((Number(value) || 0).toFixed(8));
}

function roundInr(value) {
  return Number((Number(value) || 0).toFixed(6));
}

/**
 * Determine whether a UTC timestamp falls inside DeepSeek's Peak pricing window:
 * Mon-Fri, 01:00-04:00 UTC or 06:00-10:00 UTC (excluding configured public holidays).
 */
function getDeepSeekPricingPeriod(timestamp = new Date(), holidaySet = null) {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp || Date.now());
  if (Number.isNaN(date.getTime())) return 'peak';

  if (holidaySet && holidaySet.size > 0) {
    const utcDayStr = date.toISOString().slice(0, 10);
    if (holidaySet.has(utcDayStr)) return 'off_peak';
  } else if (process.env.DEEPSEEK_HOLIDAY_DATES) {
    const utcDayStr = date.toISOString().slice(0, 10);
    const holidays = process.env.DEEPSEEK_HOLIDAY_DATES.split(',').map((s) => s.trim());
    if (holidays.includes(utcDayStr)) return 'off_peak';
  }

  const day = date.getUTCDay(); // 0 = Sun, 6 = Sat
  if (day === 0 || day === 6) return 'off_peak';

  const utcHour = date.getUTCHours();
  const isPeakWindow = (utcHour >= 1 && utcHour < 4) || (utcHour >= 6 && utcHour < 10);
  return isPeakWindow ? 'peak' : 'off_peak';
}

function applyRateOverride(baseRates, overrideEntry) {
  if (!overrideEntry) return baseRates;
  return {
    inputHit: overrideEntry.inputHit !== undefined ? Number(overrideEntry.inputHit) : baseRates.inputHit,
    inputMiss: overrideEntry.inputMiss !== undefined ? Number(overrideEntry.inputMiss) : baseRates.inputMiss,
    output: overrideEntry.output !== undefined ? Number(overrideEntry.output) : baseRates.output,
  };
}

function resolveModelPricing(provider, modelName, timestamp = new Date(), rateOverrides = null) {
  const rawModel = String(modelName || '').trim().toLowerCase();
  const rawProvider = String(provider || '').trim().toLowerCase();

  let mapped = MODEL_ALIASES[rawModel];
  if (!mapped) {
    if (rawModel.includes('4-live') || rawModel.includes('live-1')) {
      mapped = { provider: 'google', canonical: 'gemini-4-live' };
    } else if (rawModel.includes('live') || rawProvider === 'google' && rawModel.includes('live')) {
      mapped = { provider: 'google', canonical: 'gemini-3.8-live' };
    } else if (rawModel.includes('2.5-flash')) {
      mapped = { provider: 'google', canonical: 'gemini-2.5-flash' };
    } else if (rawModel.includes('gemini') || rawProvider === 'google') {
      mapped = { provider: 'google', canonical: 'gemini-3.8-flash' };
    } else if (rawModel.includes('pro') || rawModel.includes('reasoner')) {
      mapped = { provider: 'deepseek', canonical: 'deepseek-v4-pro' };
    } else {
      mapped = { provider: 'deepseek', canonical: 'deepseek-flash' };
    }
  }

  if (mapped.provider === 'deepseek') {
    const period = getDeepSeekPricingPeriod(timestamp);
    const entry = PROVIDER_PRICING.deepseek[mapped.canonical];
    const override = rateOverrides?.[`deepseek::${mapped.canonical}::${period}`];
    return {
      provider: 'deepseek',
      canonicalModel: mapped.canonical,
      pricingPeriod: period,
      ratesPer1M: applyRateOverride(entry[period], override),
      audioRatesPer1M: null,
      textRatesPer1M: null,
    };
  }

  if (mapped.canonical === 'gemini-4-live' || mapped.canonical === 'gemini-3.8-live') {
    const entry = PROVIDER_PRICING.google[mapped.canonical];
    const audioOverride =
      rateOverrides?.[`google::${mapped.canonical}::audio`] ||
      rateOverrides?.['google::gemini-3.8-live::audio'];
    const textOverride =
      rateOverrides?.[`google::${mapped.canonical}::text`] ||
      rateOverrides?.['google::gemini-3.8-live::text'];
    const audioRates = applyRateOverride(entry.audio, audioOverride);
    const textRates = applyRateOverride(entry.text, textOverride);
    return {
      provider: 'google',
      canonicalModel: mapped.canonical,
      pricingPeriod: 'live_audio',
      ratesPer1M: audioRates,
      audioRatesPer1M: audioRates,
      textRatesPer1M: textRates,
    };
  }

  const tsMs = (timestamp instanceof Date ? timestamp : new Date(timestamp || Date.now())).getTime();
  const tier = Number.isFinite(tsMs) && tsMs >= GEMINI_STANDARD_CUTOFF_MS ? 'standard' : 'intro';
  const entry = PROVIDER_PRICING.google[mapped.canonical] || PROVIDER_PRICING.google['gemini-3.8-flash'];
  const override = rateOverrides?.[`google::${entry.canonicalModel}::${tier}`];
  return {
    provider: 'google',
    canonicalModel: entry.canonicalModel,
    pricingPeriod: tier,
    ratesPer1M: applyRateOverride(entry[tier], override),
    audioRatesPer1M: null,
    textRatesPer1M: null,
  };
}

/**
 * Calculate exact provider compute cost and margin-adjusted customer charge for an AI call.
 *
 * Margin formulas:
 * - Gross Margin (`marginMode = 'gross_margin'`, default): charge = cost / (1 - targetMargin).
 *   Example: cost = $0.40, 60% gross margin -> charge = $1.00 (profit = $0.60 = 60% of revenue).
 * - Cost Markup (`marginMode = 'markup'`): charge = cost * (1 + targetMargin).
 *   Example: cost = $0.40, 60% markup -> charge = $0.64 (profit = $0.24 = 37.5% of revenue).
 */
function calculateTokenCost(params = {}) {
  const timestamp = params.timestamp || params.created_at || new Date();
  const cfg = params.pricingConfig || null;
  const usdToInr =
    Number(params.usdToInr) > 0
      ? Number(params.usdToInr)
      : (Number(cfg?.usdToInr) > 0 ? Number(cfg.usdToInr) : DEFAULT_USD_TO_INR);
  const rawMargin =
    params.targetMargin !== undefined
      ? Number(params.targetMargin)
      : (cfg?.targetMargin !== undefined ? Number(cfg.targetMargin) : DEFAULT_MARGIN_RATE);
  const targetMargin =
    Number.isFinite(rawMargin) && rawMargin >= 0 && rawMargin < 1
      ? rawMargin
      : DEFAULT_MARGIN_RATE;
  const marginMode = (params.marginMode || cfg?.marginMode) === 'markup' ? 'markup' : 'gross_margin';
  const rateOverrides = params.rateOverrides || cfg?.rateOverrides || null;

  const resolved = resolveModelPricing(params.provider, params.modelName, timestamp, rateOverrides);

  const promptTokens = nonNegInt(params.promptTokens);
  const cachedPromptTokens = Math.min(promptTokens, nonNegInt(params.cachedPromptTokens));
  const cacheMissTokens =
    params.cacheMissTokens !== undefined && params.cacheMissTokens !== null
      ? Math.max(0, nonNegInt(params.cacheMissTokens))
      : Math.max(0, promptTokens - cachedPromptTokens);

  const completionTokens = nonNegInt(params.completionTokens);
  const totalTokensRaw = nonNegInt(params.totalTokens);
  const reasoningTokens = nonNegInt(params.reasoningTokens);

  // Google Gemini sometimes reports candidatesTokenCount excluding thoughtsTokenCount,
  // reflected in totalTokenCount > promptTokenCount + candidatesTokenCount.
  let billableOutputTokens = completionTokens;
  if (resolved.provider === 'google' && totalTokensRaw > promptTokens + completionTokens) {
    const inferredThoughts = totalTokensRaw - promptTokens - completionTokens;
    billableOutputTokens = completionTokens + Math.max(reasoningTokens, inferredThoughts);
  }
  const totalTokens = totalTokensRaw > 0 ? totalTokensRaw : promptTokens + billableOutputTokens;

  let inputCacheHitCostUsd = 0;
  let inputCacheMissCostUsd = 0;
  let outputCostUsd = 0;

  if (resolved.canonicalModel === 'gemini-4-live' || resolved.canonicalModel === 'gemini-3.8-live') {
    const meta = params.metadata || {};
    const hasSplitAudio =
      params.audioInputTokens !== undefined ||
      params.audioOutputTokens !== undefined ||
      meta.audio_input_tokens !== undefined ||
      meta.audio_output_tokens !== undefined;

    if (hasSplitAudio) {
      const audioIn = Math.min(promptTokens, nonNegInt(params.audioInputTokens ?? meta.audio_input_tokens));
      const textIn = Math.max(0, promptTokens - audioIn);
      const audioOut = Math.min(billableOutputTokens, nonNegInt(params.audioOutputTokens ?? meta.audio_output_tokens));
      const textOut = Math.max(0, billableOutputTokens - audioOut);

      inputCacheMissCostUsd =
        (audioIn * resolved.audioRatesPer1M.inputMiss + textIn * resolved.textRatesPer1M.inputMiss) / ONE_MILLION;
      outputCostUsd =
        (audioOut * resolved.audioRatesPer1M.output + textOut * resolved.textRatesPer1M.output) / ONE_MILLION;
    } else {
      inputCacheMissCostUsd = (cacheMissTokens * resolved.ratesPer1M.inputMiss) / ONE_MILLION;
      inputCacheHitCostUsd = (cachedPromptTokens * resolved.ratesPer1M.inputHit) / ONE_MILLION;
      outputCostUsd = (billableOutputTokens * resolved.ratesPer1M.output) / ONE_MILLION;
    }
  } else {
    inputCacheHitCostUsd = (cachedPromptTokens * resolved.ratesPer1M.inputHit) / ONE_MILLION;
    inputCacheMissCostUsd = (cacheMissTokens * resolved.ratesPer1M.inputMiss) / ONE_MILLION;
    outputCostUsd = (billableOutputTokens * resolved.ratesPer1M.output) / ONE_MILLION;
  }

  const totalProviderCostUsd = inputCacheHitCostUsd + inputCacheMissCostUsd + outputCostUsd;
  const totalProviderCostInr = totalProviderCostUsd * usdToInr;
  const cacheSavingsUsd =
    resolved.provider === 'deepseek' || cachedPromptTokens > 0
      ? Math.max(0, (cachedPromptTokens * (resolved.ratesPer1M.inputMiss - resolved.ratesPer1M.inputHit)) / ONE_MILLION)
      : 0;

  const billableGrossMarginUsd = totalProviderCostUsd / (1 - targetMargin);
  const billableMarkupUsd = totalProviderCostUsd * (1 + targetMargin);
  const activeBillableUsd = marginMode === 'markup' ? billableMarkupUsd : billableGrossMarginUsd;

  return {
    provider: resolved.provider,
    model: resolved.canonicalModel,
    pricing_period: resolved.pricingPeriod,
    usd_to_inr: usdToInr,
    tokens: {
      prompt: promptTokens,
      input_cache_hit: cachedPromptTokens,
      input_cache_miss: cacheMissTokens,
      output_raw: completionTokens,
      reasoning: reasoningTokens,
      output_billable: billableOutputTokens,
      total: totalTokens,
    },
    rates_usd_per_1m: {
      input_cache_hit: resolved.ratesPer1M.inputHit,
      input_cache_miss: resolved.ratesPer1M.inputMiss,
      output: resolved.ratesPer1M.output,
    },
    provider_cost_usd: {
      input_cache_hit: roundUsd(inputCacheHitCostUsd),
      input_cache_miss: roundUsd(inputCacheMissCostUsd),
      input_total: roundUsd(inputCacheHitCostUsd + inputCacheMissCostUsd),
      output: roundUsd(outputCostUsd),
      total: roundUsd(totalProviderCostUsd),
      total_micros: Math.round(totalProviderCostUsd * ONE_MILLION),
      cache_savings: roundUsd(cacheSavingsUsd),
    },
    provider_cost_inr: {
      input_total: roundInr((inputCacheHitCostUsd + inputCacheMissCostUsd) * usdToInr),
      output: roundInr(outputCostUsd * usdToInr),
      total: roundInr(totalProviderCostInr),
      cache_savings: roundInr(cacheSavingsUsd * usdToInr),
    },
    billing_with_margin: {
      target_margin_percent: Math.round(targetMargin * 100),
      active_mode: marginMode,
      charge_usd: roundUsd(activeBillableUsd),
      charge_inr: roundInr(activeBillableUsd * usdToInr),
      gross_margin_charge_usd: roundUsd(billableGrossMarginUsd),
      gross_margin_charge_inr: roundInr(billableGrossMarginUsd * usdToInr),
      markup_charge_usd: roundUsd(billableMarkupUsd),
      markup_charge_inr: roundInr(billableMarkupUsd * usdToInr),
      profit_usd: roundUsd(activeBillableUsd - totalProviderCostUsd),
      profit_inr: roundInr((activeBillableUsd - totalProviderCostUsd) * usdToInr),
    },
  };
}

module.exports = {
  PROVIDER_PRICING,
  MODEL_ALIASES,
  DEFAULT_USD_TO_INR,
  DEFAULT_MARGIN_RATE,
  getDeepSeekPricingPeriod,
  resolveModelPricing,
  calculateTokenCost,
};
