const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  getDeepSeekPricingPeriod,
  calculateTokenCost,
} = require('./cost-calculator');
const { recordTokenUsage } = require('./token-logger');
const { getTokenCostReport } = require('../../../services/token-tracker');

test('DeepSeek peak vs off-peak UTC schedule matches official windows', () => {
  // Wednesday 2026-11-25 08:10 UTC (between 06:00-10:00 UTC) -> peak
  assert.equal(getDeepSeekPricingPeriod('2026-11-25T08:10:54Z'), 'peak');
  // Monday 01:30 UTC (between 01:00-04:00 UTC) -> peak
  assert.equal(getDeepSeekPricingPeriod('2026-11-23T01:30:00Z'), 'peak');
  // Monday 04:00 UTC -> off_peak
  assert.equal(getDeepSeekPricingPeriod('2026-11-23T04:00:00Z'), 'off_peak');
  // Weekday 11:00 UTC (16:30 IST after school) -> off_peak
  assert.equal(getDeepSeekPricingPeriod('2026-11-25T11:00:00Z'), 'off_peak');
  // Saturday 08:10 UTC -> off_peak
  assert.equal(getDeepSeekPricingPeriod('2026-11-28T08:10:00Z'), 'off_peak');
  // Holiday override -> off_peak even during weekday peak hour
  assert.equal(getDeepSeekPricingPeriod('2026-11-25T08:10:00Z', new Set(['2026-11-25'])), 'off_peak');
});

test('DeepSeek-Flash Peak calculates exact cache-hit, cache-miss, output, savings, and 60% margin', () => {
  // Exact live DB row #83041
  const res = calculateTokenCost({
    provider: 'deepseek',
    modelName: 'deepseek-flash',
    promptTokens: 11654,
    cachedPromptTokens: 2432,
    completionTokens: 767,
    reasoningTokens: 574,
    totalTokens: 12421,
    timestamp: '2026-11-25T08:10:54Z',
    usdToInr: 92.8,
    targetMargin: 0.6,
  });

  assert.equal(res.pricing_period, 'peak');
  assert.equal(res.tokens.input_cache_miss, 9222);

  // Hit: 2432 * 0.006 / 1M = 0.000014592
  // Miss: 9222 * 0.30 / 1M = 0.0027666
  // Out: 767 * 1.20 / 1M = 0.0009204
  // Total = 0.003701592
  assert.ok(Math.abs(res.provider_cost_usd.input_cache_hit - 0.00001459) < 1e-8);
  assert.ok(Math.abs(res.provider_cost_usd.input_cache_miss - 0.0027666) < 1e-8);
  assert.ok(Math.abs(res.provider_cost_usd.output - 0.0009204) < 1e-8);
  assert.ok(Math.abs(res.provider_cost_usd.total - 0.00370159) < 1e-8);
  assert.equal(res.provider_cost_usd.total_micros, 3702);

  // Off-peak should be half
  const offPeak = calculateTokenCost({
    provider: 'deepseek',
    modelName: 'deepseek-flash',
    promptTokens: 11654,
    cachedPromptTokens: 2432,
    completionTokens: 767,
    timestamp: '2026-11-25T16:10:54Z',
    usdToInr: 92.8,
    targetMargin: 0.6,
  });
  assert.equal(offPeak.pricing_period, 'off_peak');
  assert.ok(Math.abs(offPeak.provider_cost_usd.total * 2 - res.provider_cost_usd.total) < 2e-7);

  // 60% gross margin = total / 0.40 = 2.5x, 60% markup = total * 1.60
  assert.ok(Math.abs(res.billing_with_margin.gross_margin_charge_usd - res.provider_cost_usd.total * 2.5) < 2e-7);
  assert.ok(Math.abs(res.billing_with_margin.markup_charge_usd - res.provider_cost_usd.total * 1.6) < 2e-7);
});

test('Gemini Flash handles thinking token reconciliation and Jan 2027 rate schedule', () => {
  // Exact live DB row #82999: in=818, out=350, total=2272 -> 1104 unaccounted thoughts -> 1454 billable output
  const introCall = calculateTokenCost({
    provider: 'google',
    modelName: 'gemini-3.8-flash',
    promptTokens: 818,
    completionTokens: 350,
    totalTokens: 2272,
    timestamp: '2026-11-24T03:10:04Z',
    usdToInr: 92.8,
  });
  assert.equal(introCall.pricing_period, 'intro');
  assert.equal(introCall.tokens.output_billable, 1454);
  const expectedIntroUsd = (818 * 0.75 + 1454 * 3.75) / 1_000_000;
  assert.ok(Math.abs(introCall.provider_cost_usd.total - expectedIntroUsd) < 1e-8);

  const post2027Call = calculateTokenCost({
    provider: 'google',
    modelName: 'gemini-3.8-flash',
    promptTokens: 818,
    completionTokens: 350,
    totalTokens: 2272,
    timestamp: '2027-01-05T10:00:00Z',
    usdToInr: 92.8,
  });
  assert.equal(post2027Call.pricing_period, 'standard');
  assert.ok(Math.abs(post2027Call.provider_cost_usd.total - expectedIntroUsd * 2) < 1e-7);
});

test('Gemini Live splits audio and text token rates when split metadata is provided', () => {
  const splitVoice = calculateTokenCost({
    provider: 'google',
    modelName: 'gemini-4-live',
    promptTokens: 4000, // 3000 audio + 1000 text
    completionTokens: 1344,
    audioInputTokens: 3000,
    audioOutputTokens: 1344,
    usdToInr: 92.8,
  });
  const expectedUsd = (3000 * 3.0 + 1000 * 0.75 + 1344 * 12.0) / 1_000_000;
  assert.equal(splitVoice.pricing_period, 'live_audio');
  assert.equal(splitVoice.model, 'gemini-4-live');
  assert.ok(Math.abs(splitVoice.provider_cost_usd.total - expectedUsd) < 1e-8);

  const legacyVoice = calculateTokenCost({
    provider: 'google',
    modelName: 'gemini-3.8-live',
    promptTokens: 4000,
    completionTokens: 1344,
    audioInputTokens: 3000,
    audioOutputTokens: 1344,
    usdToInr: 92.8,
  });
  assert.ok(Math.abs(legacyVoice.provider_cost_usd.total - expectedUsd) < 1e-8);
});

test('recordTokenUsage enriches ai_token_logs.metadata.billing and appends NDJSON cost log', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloop-cost-'));
  const costLogPath = path.join(tmpDir, 'ai-token-cost.jsonl');
  const createdRows = [];

  const mockPrisma = {
    ai_token_logs: {
      create: async ({ data }) => {
        createdRows.push(data);
        return { id: 999n, ...data };
      },
    },
    ai_user_daily_token_usage: {
      upsert: async () => ({ id: 1 }),
    },
  };

  try {
    recordTokenUsage({
      userId: 181,
      featureArea: 'tutor-core',
      subFeature: 'dialogue-generator',
      provider: 'deepseek',
      modelName: 'deepseek-flash',
      promptTokens: 11654,
      cachedPromptTokens: 2432,
      completionTokens: 767,
      reasoningTokens: 574,
      totalTokens: 12421,
      timestamp: '2026-11-25T08:10:54Z',
      costLogPath,
      prismaClient: mockPrisma,
    });

    await new Promise((r) => setTimeout(r, 150));

    assert.equal(createdRows.length, 1);
    const meta = createdRows[0].metadata;
    assert.equal(meta.tokens_saved_by_cache, 2432);
    assert.equal(meta.billing.canonical_model, 'deepseek-flash');
    assert.equal(meta.billing.pricing_period, 'peak');
    assert.equal(meta.billing.input_cache_miss_tokens, 9222);
    assert.ok(meta.billing.provider_cost_usd > 0.0036 && meta.billing.provider_cost_usd < 0.0038);
    assert.equal(meta.billing.target_margin_percent, 60);

    const lines = fs.readFileSync(costLogPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const parsedLine = JSON.parse(lines[0]);
    assert.equal(parsedLine.log_id, '999');
    assert.equal(parsedLine.user_id, 181);
    assert.equal(parsedLine.tokens.input_cache_miss, 9222);
    assert.ok(parsedLine.billing_with_margin.gross_margin_charge_inr > parsedLine.provider_cost_inr.total);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getTokenCostReport aggregates real provider cost, cache savings, and 60% margin across rows', async () => {
  const fakePrisma = {
    ai_token_logs: {
      findMany: async () => [
        {
          id: 83041n,
          user_id: 181,
          feature_area: 'tutor-core',
          sub_feature: 'dialogue-generator',
          provider: 'deepseek',
          model_name: 'deepseek-flash',
          prompt_tokens: 11654,
          cached_prompt_tokens: 2432,
          completion_tokens: 767,
          reasoning_tokens: 574,
          total_tokens: 12421,
          metadata: null,
          created_at: new Date('2026-11-25T08:10:54Z'),
        },
        {
          id: 83040n,
          user_id: 181,
          feature_area: 'tutor-core',
          sub_feature: 'evaluator',
          provider: 'deepseek',
          model_name: 'deepseek-flash',
          prompt_tokens: 2120,
          cached_prompt_tokens: 1536,
          completion_tokens: 673,
          reasoning_tokens: 345,
          total_tokens: 2793,
          metadata: null,
          created_at: new Date('2026-11-25T08:10:49Z'),
        },
      ],
    },
  };

  const report = await getTokenCostReport({ userId: 181, margin: 0.6, usdInr: 92.8 }, fakePrisma);
  assert.equal(report.totals.calls, 2);
  assert.equal(report.totals.prompt_tokens, 13774);
  assert.equal(report.totals.cached_prompt_tokens, 3968);
  assert.equal(report.totals.uncached_prompt_tokens, 9806);
  assert.equal(report.by_feature.length, 2);
  assert.ok(report.totals.cache_savings_usd > 0.001);
  assert.ok(report.totals.billable_charge_usd > report.totals.provider_cost_usd);
});

test('answer-evaluator forwards userId to invokeModel for token cost attribution', async () => {
  const pathToProviders = require.resolve('../index');
  const origProviders = require.cache[pathToProviders];
  const pathToEvaluator = require.resolve('../../agents/socratic-tutor/evaluators/answer-evaluator');
  delete require.cache[pathToEvaluator];

  const capturedOptions = [];
  require.cache[pathToProviders] = {
    id: pathToProviders,
    filename: pathToProviders,
    loaded: true,
    exports: {
      invokeModel: async (_sys, _msgs, opts) => {
        capturedOptions.push(opts);
        return JSON.stringify({
          intent: 'ANSWER',
          criterion_results: [{ id: 'c1', required: true, satisfied: true, question_requirement: 'force', evidence: 'push or pull' }],
          contradictions: [],
          error_type: null,
          diff_html: null,
          complete_answer: null,
          feedback: 'Good!',
          reasoning: 'Clear',
        });
      },
      extractJson: JSON.parse,
    },
  };

  try {
    const { evaluateStudentTurn } = require(pathToEvaluator);
    await evaluateStudentTurn({
      studentMessage: 'A force is a push or pull',
      lastQuestionText: 'What is a force?',
      topicTitle: 'Force',
      currentGoal: { title: 'Define force', description: 'Force is a push or pull.' },
      userId: 777,
    });
    assert.equal(capturedOptions.length, 1);
    assert.equal(capturedOptions[0].userId, 777);
    assert.equal(capturedOptions[0].subFeature, 'evaluator');
  } finally {
    delete require.cache[pathToEvaluator];
    if (origProviders) require.cache[pathToProviders] = origProviders;
    else delete require.cache[pathToProviders];
  }
});
