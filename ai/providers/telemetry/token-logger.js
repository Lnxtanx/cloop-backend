/**
 * AI Provider Telemetry & Token Cost Logger
 * Records token consumption, cache hits, thinking tokens, latency,
 * real compute cost (USD/INR), and target-margin pricing across all provider invocations.
 */

const fs = require('fs');
const path = require('path');
const { calculateTokenCost } = require('./cost-calculator');

const DEFAULT_COST_LOG_PATH = path.join(__dirname, '../../../logs/ai-token-cost.jsonl');

let defaultPrisma = null;
try {
  defaultPrisma = require('../../../lib/prisma');
} catch (_) {
  try {
    defaultPrisma = require('../../lib/prisma');
  } catch (__) {
    // Graceful fallback for isolated test suites
  }
}

let billingPricingConfig = null;
let billingWalletService = null;
try {
  billingPricingConfig = require('../../../services/billing/pricing-config');
  billingWalletService = require('../../../services/billing/wallet-service');
} catch (_) {
  // Optional during isolated provider unit tests
}

async function appendCostAuditLine(filePath, entry) {
  if (!filePath) return;
  try {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.appendFile(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (err) {
    console.error('[TokenLogger] ⚠️ Failed writing cost audit file:', err.message);
  }
}

/**
 * Asynchronously log token usage and real provider compute cost for any AI operation.
 * Non-blocking: Errors are caught and logged without interrupting main execution.
 *
 * @param {Object} params
 * @param {number|null} [params.userId=null] - User ID associated with the call
 * @param {string} params.featureArea - Feature area ('tutor-core', 'curriculum', 'academic-graph')
 * @param {string} [params.subFeature=null] - Sub-feature ('evaluator', 'dialogue-generator', etc.)
 * @param {string} [params.provider='deepseek'] - LLM Provider name
 * @param {string} [params.modelName='deepseek-v4-pro'] - Model name
 * @param {number} [params.promptTokens=0] - Input tokens
 * @param {number} [params.completionTokens=0] - Output tokens
 * @param {number} [params.totalTokens=0] - Total tokens
 * @param {number} [params.cachedPromptTokens=0] - Prompt cache hit tokens
 * @param {number} [params.cacheMissTokens] - Explicit uncached prompt tokens
 * @param {number} [params.reasoningTokens=0] - Thinking tokens
 * @param {number} [params.audioInputTokens] - Explicit Live audio input tokens
 * @param {number} [params.audioOutputTokens] - Explicit Live audio output tokens
 * @param {number} [params.requestDurationMs=0] - Call duration in ms
 * @param {string} [params.status='success'] - 'success' or 'failed'
 * @param {Object} [params.metadata=null] - Additional metadata
 * @param {number} [params.targetMargin] - Target gross margin/markup fraction (default 0.60)
 * @param {string} [params.marginMode='gross_margin'] - 'gross_margin' or 'markup'
 * @param {number} [params.usdToInr] - Override USD/INR rate
 * @param {string|null} [params.costLogPath] - Override NDJSON cost audit log path (null disables)
 * @param {Object} [params.prismaClient=null] - Optional injected prisma client
 */
function recordTokenUsage(params = {}) {
  const prisma = params.prismaClient || defaultPrisma;
  const costLogPath =
    params.costLogPath !== undefined
      ? params.costLogPath
      : (params.prismaClient ? null : DEFAULT_COST_LOG_PATH);
  if (!prisma && !costLogPath) return;

  setImmediate(async () => {
    try {
      const userId = params.userId ? parseInt(params.userId, 10) : null;
      const promptTokens = Math.max(0, parseInt(params.promptTokens, 10) || 0);
      const completionTokens = Math.max(0, parseInt(params.completionTokens, 10) || 0);
      const cachedPromptTokens = Math.max(0, parseInt(params.cachedPromptTokens, 10) || 0);
      const reasoningTokens = Math.max(0, parseInt(params.reasoningTokens, 10) || 0);

      const featureArea = (params.featureArea || 'general').trim();
      const subFeature = params.subFeature ? params.subFeature.trim() : null;
      const provider = (params.provider || 'deepseek').trim();
      const modelName = (params.modelName || 'deepseek-v4-pro').trim();
      const status = (params.status || 'success').trim();
      const timestamp = params.timestamp ? new Date(params.timestamp) : new Date();

      const liveConfig =
        params.pricingConfig ||
        (!params.prismaClient && billingPricingConfig?.getLivePricingConfig
          ? await billingPricingConfig.getLivePricingConfig()
          : null);

      const costBreakdown = calculateTokenCost({
        provider,
        modelName,
        promptTokens,
        cachedPromptTokens,
        cacheMissTokens: params.cacheMissTokens,
        completionTokens,
        reasoningTokens,
        totalTokens: params.totalTokens,
        audioInputTokens: params.audioInputTokens,
        audioOutputTokens: params.audioOutputTokens,
        subFeature,
        metadata: params.metadata,
        timestamp,
        pricingConfig: liveConfig,
        usdToInr: params.usdToInr,
        targetMargin: params.targetMargin,
        marginMode: params.marginMode,
      });

      const totalTokens = costBreakdown.tokens.total;
      const cacheHitRatio = promptTokens > 0 ? Number((cachedPromptTokens / promptTokens).toFixed(4)) : 0;

      const billingMeta = {
        pricing_period: costBreakdown.pricing_period,
        canonical_model: costBreakdown.model,
        usd_to_inr: costBreakdown.usd_to_inr,
        input_cache_hit_tokens: costBreakdown.tokens.input_cache_hit,
        input_cache_miss_tokens: costBreakdown.tokens.input_cache_miss,
        output_billable_tokens: costBreakdown.tokens.output_billable,
        rates_usd_per_1m: costBreakdown.rates_usd_per_1m,
        input_cache_hit_cost_usd: costBreakdown.provider_cost_usd.input_cache_hit,
        input_cache_miss_cost_usd: costBreakdown.provider_cost_usd.input_cache_miss,
        output_cost_usd: costBreakdown.provider_cost_usd.output,
        provider_cost_usd: costBreakdown.provider_cost_usd.total,
        provider_cost_micros: costBreakdown.provider_cost_usd.total_micros,
        provider_cost_inr: costBreakdown.provider_cost_inr.total,
        cache_savings_usd: costBreakdown.provider_cost_usd.cache_savings,
        target_margin_percent: costBreakdown.billing_with_margin.target_margin_percent,
        margin_mode: costBreakdown.billing_with_margin.active_mode,
        billable_charge_usd: costBreakdown.billing_with_margin.charge_usd,
        billable_charge_inr: costBreakdown.billing_with_margin.charge_inr,
        billable_gross_margin_usd: costBreakdown.billing_with_margin.gross_margin_charge_usd,
        billable_gross_margin_inr: costBreakdown.billing_with_margin.gross_margin_charge_inr,
        billable_markup_usd: costBreakdown.billing_with_margin.markup_charge_usd,
        billable_markup_inr: costBreakdown.billing_with_margin.markup_charge_inr,
      };

      const enrichedMetadata = {
        ...(params.metadata || {}),
        cache_hit_ratio: cacheHitRatio,
        tokens_saved_by_cache: cachedPromptTokens,
        billing: billingMeta,
      };

      // 1. Insert raw token + billing cost log record into PostgreSQL
      let createdLogId = null;
      if (prisma?.ai_token_logs?.create) {
        const created = await prisma.ai_token_logs.create({
          data: {
            user_id: userId,
            feature_area: featureArea,
            sub_feature: subFeature,
            provider,
            model_name: modelName,
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: totalTokens,
            cached_prompt_tokens: cachedPromptTokens,
            reasoning_tokens: reasoningTokens,
            request_duration_ms: params.requestDurationMs || 0,
            status,
            metadata: enrichedMetadata,
          },
        });
        createdLogId = created?.id !== undefined && created?.id !== null ? created.id.toString() : null;
      }

      // 2. If user_id exists, update daily aggregates
      if (userId && prisma?.ai_user_daily_token_usage?.upsert) {
        const today = new Date();
        today.setUTCHours(0, 0, 0, 0);

        const areas = Array.from(new Set([featureArea, 'all']));
        for (const area of areas) {
          await prisma.ai_user_daily_token_usage.upsert({
            where: {
              user_id_date_feature_area: {
                user_id: userId,
                date: today,
                feature_area: area,
              },
            },
            update: {
              total_prompt_tokens: { increment: promptTokens },
              total_completion_tokens: { increment: completionTokens },
              total_tokens: { increment: totalTokens },
              total_calls: { increment: 1 },
              updated_at: new Date(),
            },
            create: {
              user_id: userId,
              date: today,
              feature_area: area,
              total_prompt_tokens: BigInt(promptTokens),
              total_completion_tokens: BigInt(completionTokens),
              total_tokens: BigInt(totalTokens),
              total_calls: 1,
            },
          }).catch(err => {
            console.error(`[TokenLogger] Error updating daily usage (${area}):`, err.message);
          });
        }
      }

      // 3. Pay-as-you-go wallet debit (when userId exists, call succeeded, and DB wallet tables are active)
      if (
        userId &&
        status === 'success' &&
        !params.skipWalletDebit &&
        !params.metadata?.is_demo &&
        billingWalletService?.debitWalletForUsage &&
        prisma?.user_wallets?.findUnique &&
        (!liveConfig || liveConfig.enforceWalletBalance !== false)
      ) {
        try {
          const debitKey = createdLogId ? `ai_log_${createdLogId}` : undefined;
          const debitRes = await billingWalletService.debitWalletForUsage({
            userId,
            costBreakdown,
            featureArea,
            subFeature,
            platform: params.metadata?.platform || null,
            aiTokenLogId: createdLogId,
            idempotencyKey: debitKey,
            metadata: {
              ...(params.metadata || {}),
              provider_cost_usd: costBreakdown.provider_cost_usd.total,
            },
            prismaClient: prisma,
            liveConfig,
          });
          if (debitRes?.wallet) {
            console.log(
              `[Wallet] 💳 Debited ₹${costBreakdown.billing_with_margin.charge_inr.toFixed(4)} from User ${userId} -> New Balance: ₹${debitRes.wallet.balance_exact_inr.toFixed(2)}`
            );
          }
        } catch (walletErr) {
          console.error('[TokenLogger] ⚠️ Wallet debit skipped/failed:', walletErr.message);
        }
      }

      // 4. Append structured NDJSON compute-cost ledger line
      if (costLogPath) {
        await appendCostAuditLine(costLogPath, {
          timestamp: timestamp.toISOString(),
          log_id: createdLogId,
          user_id: userId,
          feature_area: featureArea,
          sub_feature: subFeature,
          provider: costBreakdown.provider,
          model_name: modelName,
          canonical_model: costBreakdown.model,
          pricing_period: costBreakdown.pricing_period,
          status,
          duration_ms: params.requestDurationMs || 0,
          tokens: costBreakdown.tokens,
          rates_usd_per_1m: costBreakdown.rates_usd_per_1m,
          provider_cost_usd: costBreakdown.provider_cost_usd,
          provider_cost_inr: costBreakdown.provider_cost_inr,
          billing_with_margin: costBreakdown.billing_with_margin,
        });
      }

      const cacheSavingsNote = cachedPromptTokens > 0 ? ` (Cached: ${cachedPromptTokens} | ${(cacheHitRatio * 100).toFixed(1)}% hit)` : '';
      const reasoningNote = reasoningTokens > 0 ? ` (Thinking: ${reasoningTokens})` : '';
      const costNote = ` | Cost: $${costBreakdown.provider_cost_usd.total.toFixed(5)} (₹${costBreakdown.provider_cost_inr.total.toFixed(3)}) | Charge@${costBreakdown.billing_with_margin.target_margin_percent}%GM: ₹${costBreakdown.billing_with_margin.gross_margin_charge_inr.toFixed(3)}`;
      console.log(`[TokenLogger] 📊 ${provider}/${modelName} (${costBreakdown.pricing_period}) | ${totalTokens} tokens (${promptTokens} in / ${completionTokens} out)${cacheSavingsNote}${reasoningNote}${costNote} | Feature: ${featureArea}/${subFeature || '-'} | User: ${userId || 'Anon'}`);
    } catch (error) {
      console.error('[TokenLogger] ❌ Error recording token log:', error.message);
    }
  });
}

module.exports = {
  recordTokenUsage,
  DEFAULT_COST_LOG_PATH,
};
