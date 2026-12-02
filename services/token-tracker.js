const prisma = require('../lib/prisma');
const { recordTokenUsage, DEFAULT_COST_LOG_PATH } = require('../ai/providers/telemetry/token-logger');
const {
    PROVIDER_PRICING,
    DEFAULT_USD_TO_INR,
    DEFAULT_MARGIN_RATE,
    calculateTokenCost,
} = require('../ai/providers/telemetry/cost-calculator');
const { getLivePricingConfig } = require('./billing/pricing-config');

/**
 * AI Token Tracker Service
 * Delegates raw telemetry + real compute-cost logging to `token-logger.js`
 * and provides aggregated usage & billing cost analytics across historical and live logs.
 */

function logTokenUsage(params = {}) {
    return recordTokenUsage({
        ...params,
        prismaClient: params.prismaClient || prisma,
        costLogPath: params.costLogPath !== undefined
            ? params.costLogPath
            : (params.prismaClient ? null : DEFAULT_COST_LOG_PATH),
    });
}

function buildDateWhere(filters = {}) {
    const where = {};
    if (filters.userId) {
        where.user_id = parseInt(filters.userId, 10);
    }
    if (filters.featureArea && filters.featureArea !== 'all') {
        where.feature_area = filters.featureArea;
    }
    if (filters.status) {
        where.status = filters.status;
    }
    if (filters.fromDate || filters.toDate) {
        where.created_at = {};
        if (filters.fromDate) where.created_at.gte = new Date(filters.fromDate);
        if (filters.toDate) where.created_at.lte = new Date(filters.toDate);
    }
    return where;
}

/**
 * Get aggregated token usage analytics with optional filtering
 *
 * @param {Object} filters
 * @param {number} [filters.userId]
 * @param {string} [filters.featureArea]
 * @param {string} [filters.fromDate]
 * @param {string} [filters.toDate]
 */
async function getTokenUsageSummary(filters = {}) {
    const where = buildDateWhere(filters);

    // Total totals
    const aggregate = await prisma.ai_token_logs.aggregate({
        where,
        _sum: {
            prompt_tokens: true,
            completion_tokens: true,
            total_tokens: true,
            cached_prompt_tokens: true,
            reasoning_tokens: true
        },
        _count: {
            id: true
        }
    });

    // Group by feature_area
    const byFeatureRaw = await prisma.ai_token_logs.groupBy({
        by: ['feature_area'],
        where,
        _sum: {
            prompt_tokens: true,
            completion_tokens: true,
            total_tokens: true
        },
        _count: {
            id: true
        }
    });

    // Group by model_name
    const byModelRaw = await prisma.ai_token_logs.groupBy({
        by: ['model_name', 'provider'],
        where,
        _sum: {
            prompt_tokens: true,
            completion_tokens: true,
            total_tokens: true
        },
        _count: {
            id: true
        }
    });

    return {
        totals: {
            total_calls: aggregate._count.id || 0,
            prompt_tokens: aggregate._sum.prompt_tokens || 0,
            completion_tokens: aggregate._sum.completion_tokens || 0,
            total_tokens: aggregate._sum.total_tokens || 0,
            cached_prompt_tokens: aggregate._sum.cached_prompt_tokens || 0,
            reasoning_tokens: aggregate._sum.reasoning_tokens || 0,
        },
        by_feature: byFeatureRaw.map(f => ({
            feature_area: f.feature_area,
            calls: f._count.id,
            prompt_tokens: f._sum.prompt_tokens || 0,
            completion_tokens: f._sum.completion_tokens || 0,
            total_tokens: f._sum.total_tokens || 0
        })),
        by_model: byModelRaw.map(m => ({
            model_name: m.model_name,
            provider: m.provider,
            calls: m._count.id,
            prompt_tokens: m._sum.prompt_tokens || 0,
            completion_tokens: m._sum.completion_tokens || 0,
            total_tokens: m._sum.total_tokens || 0
        }))
    };
}

function createEmptyBucket() {
    return {
        calls: 0,
        prompt_tokens: 0,
        cached_prompt_tokens: 0,
        uncached_prompt_tokens: 0,
        completion_tokens: 0,
        reasoning_tokens: 0,
        total_tokens: 0,
        input_cache_hit_cost_usd: 0,
        input_cache_miss_cost_usd: 0,
        output_cost_usd: 0,
        provider_cost_usd: 0,
        provider_cost_inr: 0,
        cache_savings_usd: 0,
        billable_charge_usd: 0,
        billable_charge_inr: 0,
    };
}

function accumulateBucket(bucket, cost) {
    bucket.calls += 1;
    bucket.prompt_tokens += cost.tokens.prompt;
    bucket.cached_prompt_tokens += cost.tokens.input_cache_hit;
    bucket.uncached_prompt_tokens += cost.tokens.input_cache_miss;
    bucket.completion_tokens += cost.tokens.output_billable;
    bucket.reasoning_tokens += cost.tokens.reasoning;
    bucket.total_tokens += cost.tokens.total;
    bucket.input_cache_hit_cost_usd += cost.provider_cost_usd.input_cache_hit;
    bucket.input_cache_miss_cost_usd += cost.provider_cost_usd.input_cache_miss;
    bucket.output_cost_usd += cost.provider_cost_usd.output;
    bucket.provider_cost_usd += cost.provider_cost_usd.total;
    bucket.provider_cost_inr += cost.provider_cost_inr.total;
    bucket.cache_savings_usd += cost.provider_cost_usd.cache_savings;
    bucket.billable_charge_usd += cost.billing_with_margin.charge_usd;
    bucket.billable_charge_inr += cost.billing_with_margin.charge_inr;
}

function finalizeBucket(bucket, extras = {}) {
    return {
        ...extras,
        calls: bucket.calls,
        prompt_tokens: bucket.prompt_tokens,
        cached_prompt_tokens: bucket.cached_prompt_tokens,
        uncached_prompt_tokens: bucket.uncached_prompt_tokens,
        cache_hit_ratio: bucket.prompt_tokens > 0
            ? Number((bucket.cached_prompt_tokens / bucket.prompt_tokens).toFixed(4))
            : 0,
        completion_tokens: bucket.completion_tokens,
        reasoning_tokens: bucket.reasoning_tokens,
        total_tokens: bucket.total_tokens,
        input_cache_hit_cost_usd: Number(bucket.input_cache_hit_cost_usd.toFixed(6)),
        input_cache_miss_cost_usd: Number(bucket.input_cache_miss_cost_usd.toFixed(6)),
        output_cost_usd: Number(bucket.output_cost_usd.toFixed(6)),
        provider_cost_usd: Number(bucket.provider_cost_usd.toFixed(6)),
        provider_cost_inr: Number(bucket.provider_cost_inr.toFixed(4)),
        cache_savings_usd: Number(bucket.cache_savings_usd.toFixed(6)),
        billable_charge_usd: Number(bucket.billable_charge_usd.toFixed(6)),
        billable_charge_inr: Number(bucket.billable_charge_inr.toFixed(4)),
        profit_usd: Number((bucket.billable_charge_usd - bucket.provider_cost_usd).toFixed(6)),
        profit_inr: Number((bucket.billable_charge_inr - bucket.provider_cost_inr).toFixed(4)),
    };
}

/**
 * Compute real provider compute costs and margin-adjusted customer charges across `ai_token_logs`.
 * Works both on new logs (`metadata.billing`) and historically on all logged token rows.
 */
async function getTokenCostReport(filters = {}, prismaClient = prisma) {
    const liveConfig = await getLivePricingConfig({ prismaClient }).catch(() => null);
    const usdToInr = Number(filters.usdInr) > 0
        ? Number(filters.usdInr)
        : (liveConfig?.usdToInr || DEFAULT_USD_TO_INR);
    const targetMargin =
        filters.margin !== undefined && Number(filters.margin) >= 0 && Number(filters.margin) < 1
            ? Number(filters.margin)
            : (liveConfig?.targetMargin !== undefined ? liveConfig.targetMargin : DEFAULT_MARGIN_RATE);
    const marginMode = (filters.marginMode || liveConfig?.marginMode) === 'markup' ? 'markup' : 'gross_margin';
    const rateOverrides = liveConfig?.rateOverrides || null;
    const recentLimit = Math.min(100, Math.max(1, parseInt(filters.limit, 10) || 25));

    const where = buildDateWhere({ ...filters, status: filters.status || 'success' });
    const rows = await prismaClient.ai_token_logs.findMany({
        where,
        select: {
            id: true,
            user_id: true,
            feature_area: true,
            sub_feature: true,
            provider: true,
            model_name: true,
            prompt_tokens: true,
            cached_prompt_tokens: true,
            completion_tokens: true,
            reasoning_tokens: true,
            total_tokens: true,
            metadata: true,
            created_at: true,
        },
        orderBy: { created_at: 'desc' },
    });

    const totalsBucket = createEmptyBucket();
    const byFeatureMap = new Map();
    const byModelMap = new Map();
    const recentCalls = [];

    for (const row of rows) {
        const cost = calculateTokenCost({
            provider: row.provider,
            modelName: row.model_name,
            promptTokens: row.prompt_tokens,
            cachedPromptTokens: row.cached_prompt_tokens,
            completionTokens: row.completion_tokens,
            reasoningTokens: row.reasoning_tokens,
            totalTokens: row.total_tokens,
            metadata: row.metadata,
            timestamp: row.created_at || new Date(),
            usdToInr,
            targetMargin,
            marginMode,
            rateOverrides,
        });

        accumulateBucket(totalsBucket, cost);

        const featureKey = `${row.feature_area || 'general'}::${row.sub_feature || '-'}`;
        if (!byFeatureMap.has(featureKey)) {
            byFeatureMap.set(featureKey, {
                feature_area: row.feature_area || 'general',
                sub_feature: row.sub_feature || null,
                bucket: createEmptyBucket(),
            });
        }
        accumulateBucket(byFeatureMap.get(featureKey).bucket, cost);

        const modelKey = `${cost.provider}::${cost.model}::${cost.pricing_period}`;
        if (!byModelMap.has(modelKey)) {
            byModelMap.set(modelKey, {
                provider: cost.provider,
                model: cost.model,
                pricing_period: cost.pricing_period,
                rates_usd_per_1m: cost.rates_usd_per_1m,
                bucket: createEmptyBucket(),
            });
        }
        accumulateBucket(byModelMap.get(modelKey).bucket, cost);

        if (recentCalls.length < recentLimit) {
            recentCalls.push({
                id: row.id !== undefined && row.id !== null ? row.id.toString() : null,
                user_id: row.user_id,
                feature_area: row.feature_area,
                sub_feature: row.sub_feature,
                created_at: row.created_at,
                ...cost,
            });
        }
    }

    return {
        config: {
            usd_to_inr: usdToInr,
            target_margin_percent: Math.round(targetMargin * 100),
            margin_mode: marginMode,
        },
        provider_rates_usd_per_1m: PROVIDER_PRICING,
        totals: finalizeBucket(totalsBucket),
        by_feature: Array.from(byFeatureMap.values())
            .map((entry) => finalizeBucket(entry.bucket, {
                feature_area: entry.feature_area,
                sub_feature: entry.sub_feature,
            }))
            .sort((a, b) => b.provider_cost_usd - a.provider_cost_usd),
        by_model_and_period: Array.from(byModelMap.values())
            .map((entry) => finalizeBucket(entry.bucket, {
                provider: entry.provider,
                model: entry.model,
                pricing_period: entry.pricing_period,
                rates_usd_per_1m: entry.rates_usd_per_1m,
            }))
            .sort((a, b) => b.provider_cost_usd - a.provider_cost_usd),
        recent_calls: recentCalls,
    };
}

module.exports = {
    logTokenUsage,
    getTokenUsageSummary,
    getTokenCostReport,
};
