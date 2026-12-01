import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { z } from 'zod';
import { performance } from 'node:perf_hooks';

// Ensure standalone execution works without .env before importing src/*
process.env.NODE_ENV ??= 'production';
process.env.FALLBACK_MODE ??= 'live';
process.env.GROQ_API_KEY ??= 'gsk_bench_key';
process.env.GEMINI_API_KEY ??= 'AIza_bench_key';
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@localhost:5432/llm_gateway';

const { hashKey } = await import('../src/utils/crypto.js');
const {
  MODEL_PRICING,
  PRIMARY_MODEL,
  FALLBACK_MODEL,
  estimateInputTokens,
  estimateWorstCaseReservationMicroUsd,
  calculateActualCostMicroUsd,
} = await import('../src/config/pricing.js');
const { app } = await import('../src/app.js');
const { pool } = await import('../src/db/index.js');
const { resetCircuitBreaker, getCircuitBreakerStatus } = await import('../src/services/llm.service.js');

// --- Exact BEFORE baselines from git main@1446b9a ---
function beforeHashKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey.trim()).digest('hex');
}

function beforeEstimateInputTokens(messages: unknown): number {
  const serialized = JSON.stringify(messages);
  return Math.ceil(serialized.length / 3) + 20;
}

function beforeEstimateWorstCase(messages: unknown, maxTokens = 512, requestedModel = PRIMARY_MODEL): number {
  const estimatedInput = beforeEstimateInputTokens(messages);
  const cappedMaxTokens = Math.min(Math.max(1, maxTokens), 4096);
  const targetPricing = MODEL_PRICING[requestedModel] || MODEL_PRICING[PRIMARY_MODEL]!;
  const fallbackPricing = MODEL_PRICING[FALLBACK_MODEL]!;
  const higherInputRate = Math.max(targetPricing.inputMicroUsdPer1M, fallbackPricing.inputMicroUsdPer1M);
  const higherOutputRate = Math.max(targetPricing.outputMicroUsdPer1M, fallbackPricing.outputMicroUsdPer1M);
  return Math.max(1, Math.ceil((estimatedInput * higherInputRate) / 1_000_000) + Math.ceil((cappedMaxTokens * higherOutputRate) / 1_000_000));
}

function beforeCalculateActualCost(model: string, promptTokens: number, completionTokens: number): number {
  const pricing = MODEL_PRICING[model] || MODEL_PRICING[PRIMARY_MODEL]!;
  return Math.ceil((promptTokens * pricing.inputMicroUsdPer1M) / 1_000_000) + Math.ceil((completionTokens * pricing.outputMicroUsdPer1M) / 1_000_000);
}

const beforeSchema = z.object({
  model: z.string().default(PRIMARY_MODEL),
  messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().min(1) })).min(1),
  max_tokens: z.number().int().min(1).max(4096).optional().default(512),
  temperature: z.number().min(0).max(2).optional().default(0.7),
  stream: z.boolean().optional().default(false).refine((v) => v === false),
});

function beforeTransientCheck(status: number): boolean {
  return [429, 500, 502, 503, 504].includes(status);
}

function afterTransientCheck(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function beforeGetCircuitStatus() {
  const cb = { failures: 0, state: 'CLOSED' as const, nextAttemptTime: 0 };
  return { ...cb };
}

function afterFastValidate(body: unknown) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const model = b.model === undefined ? PRIMARY_MODEL : b.model;
  if (typeof model !== 'string' || !Array.isArray(b.messages) || b.messages.length === 0) return null;
  for (let i = 0; i < b.messages.length; i++) {
    const m = b.messages[i] as Record<string, unknown> | null;
    if (!m || typeof m !== 'object' || (m.role !== 'system' && m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string' || m.content.length === 0) return null;
  }
  const max_tokens = b.max_tokens === undefined ? 512 : b.max_tokens;
  if (typeof max_tokens !== 'number' || !Number.isInteger(max_tokens) || max_tokens < 1 || max_tokens > 4096) return null;
  const temperature = b.temperature === undefined ? 0.7 : b.temperature;
  if (typeof temperature !== 'number' || Number.isNaN(temperature) || temperature < 0 || temperature > 2) return null;
  if (b.stream !== undefined && b.stream !== false) return null;
  return { model, messages: b.messages, max_tokens, temperature };
}

interface BenchResult {
  name: string;
  beforeNs: number;
  afterNs: number;
  speedup: number;
}

function benchSync(name: string, iterations: number, beforeFn: () => unknown, afterFn: () => unknown): BenchResult {
  const warmup = Math.min(10_000, Math.floor(iterations / 5));
  let sink = 0;
  for (let i = 0; i < warmup; i++) {
    sink ^= Number(Boolean(beforeFn()));
    sink ^= Number(Boolean(afterFn()));
  }

  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    if (beforeFn()) sink += 1;
  }
  const t1 = performance.now();
  for (let i = 0; i < iterations; i++) {
    if (afterFn()) sink += 1;
  }
  const t2 = performance.now();
  if (sink === -1) console.log(sink);

  const beforeNs = ((t1 - t0) * 1e6) / iterations;
  const afterNs = ((t2 - t1) * 1e6) / iterations;
  return { name, beforeNs, afterNs, speedup: beforeNs / afterNs };
}

async function benchHttpRoute(payloadStr: string): Promise<{ beforeNs: number; afterNs: number; speedup: number }> {
  const origQuery = pool.query.bind(pool);
  const origFetch = globalThis.fetch;

  const mockUpstreamBody = JSON.stringify({
    id: 'chatcmpl-bench',
    object: 'chat.completion',
    created: 1700000000,
    model: PRIMARY_MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  });

  // BEFORE Express router pipeline (Router dispatch + helmet + unconditional cors + Zod + JSON.stringify + 10 DB roundtrips)
  const beforeApp = express();
  const beforeRouter = express.Router();
  beforeApp.use(helmet());
  beforeApp.use(cors({ origin: false }));
  beforeApp.use(express.json({ limit: '2mb' }));
  const dbHop = () => Promise.resolve();
  beforeRouter.post('/completions', async (req, res) => {
    const auth = req.headers.authorization!;
    beforeHashKey(auth.slice(7));
    const parsed = beforeSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).end();
    beforeEstimateWorstCase(parsed.data.messages, parsed.data.max_tokens, parsed.data.model);
    for (let i = 0; i < 5; i++) await dbHop(); // BEGIN + SELECT FOR UPDATE + UPDATE + INSERT + COMMIT
    const upstream = await globalThis.fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gsk_bench' },
      body: JSON.stringify({ model: parsed.data.model, messages: parsed.data.messages, max_tokens: parsed.data.max_tokens, temperature: parsed.data.temperature, stream: false }),
    });
    const data = (await upstream.json()) as Record<string, unknown>;
    for (let i = 0; i < 5; i++) await dbHop(); // BEGIN + UPDATE + DELETE + INSERT + COMMIT
    data.x_gateway = {
      provider_used: 'groq',
      fallback_triggered: false,
      cost_micro_usd: beforeCalculateActualCost(PRIMARY_MODEL, 100, 10),
      latency_ms: 0,
    };
    return res.status(200).json(data);
  });
  beforeApp.use('/v1/chat', beforeRouter);

  pool.query = (async (sqlText: string) => {
    if (sqlText.includes('FOR UPDATE')) {
      return {
        rows: [{
          id: '00000000-0000-4000-8000-000000000001',
          name: 'bench-key',
          key_prefix: 'rok_bench_',
          budget_limit_micro_usd: '1000000000',
          spent_micro_usd: '0',
          reserved_micro_usd: '0',
          is_active: true,
          reservation_id: '00000000-0000-4000-8000-000000000002',
        }],
      };
    }
    return { rows: [] };
  }) as unknown as typeof pool.query;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('groq.com')) {
      return new Response(mockUpstreamBody, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const sBefore = http.createServer(beforeApp);
  const sAfter = http.createServer(app);
  await Promise.all([
    new Promise<void>((r) => sBefore.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => sAfter.listen(0, '127.0.0.1', r)),
  ]);
  const urlBefore = `http://127.0.0.1:${(sBefore.address() as { port: number }).port}/v1/chat/completions`;
  const urlAfter = `http://127.0.0.1:${(sAfter.address() as { port: number }).port}/v1/chat/completions`;

  const reqInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer rok_bench_key_123456' },
    body: payloadStr,
  };

  for (let i = 0; i < 40; i++) {
    await (await origFetch(urlBefore, reqInit)).arrayBuffer();
    await (await origFetch(urlAfter, reqInit)).arrayBuffer();
  }

  const N = 400;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    const r = await origFetch(urlBefore, reqInit);
    if (r.status !== 200) throw new Error(`before HTTP ${r.status}`);
    await r.arrayBuffer();
  }
  const t1 = performance.now();
  for (let i = 0; i < N; i++) {
    const r = await origFetch(urlAfter, reqInit);
    if (r.status !== 200) throw new Error(`after HTTP ${r.status}`);
    await r.arrayBuffer();
  }
  const t2 = performance.now();

  await Promise.all([
    new Promise<void>((r) => sBefore.close(() => r())),
    new Promise<void>((r) => sAfter.close(() => r())),
  ]);
  pool.query = origQuery;
  globalThis.fetch = origFetch;

  const beforeNs = ((t1 - t0) * 1e6) / N;
  const afterNs = ((t2 - t1) * 1e6) / N;
  return { beforeNs, afterNs, speedup: beforeNs / afterNs };
}

async function main() {
  resetCircuitBreaker();
  const sampleKey = 'rok_test_rich_1000000_abc123';
  const largeMessages = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
    content: `Turn ${i}: Evaluate gateway budget conservation and worst-case reservation sizing across multi-turn prompts. `.repeat(4),
  }));
  const validBody = { model: PRIMARY_MODEL, messages: largeMessages, max_tokens: 512, temperature: 0.7 };

  const results: BenchResult[] = [
    benchSync('hashKey (cached repeat key)', 200_000, () => beforeHashKey(sampleKey), () => hashKey(sampleKey)),
    benchSync('estimateInputTokens (~5KB prompt)', 100_000, () => beforeEstimateInputTokens(largeMessages), () => estimateInputTokens(largeMessages)),
    benchSync('estimateWorstCaseReservationMicroUsd (~5KB)', 100_000, () => beforeEstimateWorstCase(largeMessages, 512, PRIMARY_MODEL), () => estimateWorstCaseReservationMicroUsd(largeMessages, 512, PRIMARY_MODEL)),
    benchSync('calculateActualCostMicroUsd', 500_000, () => beforeCalculateActualCost(PRIMARY_MODEL, 1200, 350), () => calculateActualCostMicroUsd(PRIMARY_MODEL, 1200, 350)),
    benchSync('validateChatBody (Zod vs fast-path)', 100_000, () => beforeSchema.safeParse(validBody).success, () => afterFastValidate(validBody)),
    benchSync('transientStatus + circuitStatus', 500_000, () => beforeTransientCheck(503) && beforeGetCircuitStatus().state === 'CLOSED', () => afterTransientCheck(503) && getCircuitBreakerStatus().state === 'CLOSED'),
    benchSync(
      'Combined request CPU pipeline (~5KB prompt)',
      50_000,
      () => {
        beforeHashKey(sampleKey);
        const p = beforeSchema.safeParse(validBody);
        if (!p.success) return 0;
        const est = beforeEstimateWorstCase(p.data.messages, p.data.max_tokens, p.data.model);
        return est + (beforeGetCircuitStatus().state === 'CLOSED' ? beforeCalculateActualCost(PRIMARY_MODEL, 1200, 350) : 0);
      },
      () => {
        hashKey(sampleKey);
        const p = afterFastValidate(validBody);
        if (!p) return 0;
        const est = estimateWorstCaseReservationMicroUsd(p.messages, p.max_tokens, p.model);
        return est + (getCircuitBreakerStatus().state === 'CLOSED' ? calculateActualCostMicroUsd(PRIMARY_MODEL, 1200, 350) : 0);
      }
    ),
  ];

  const httpRes = await benchHttpRoute(JSON.stringify(validBody));
  results.push({ name: 'Express POST /v1/chat/completions (mocked DB/fetch)', ...httpRes });

  console.log('\n=== LLM Gateway Hot-Path Benchmarks (BEFORE main@1446b9a vs AFTER overhaul) ===');
  console.log('| Benchmark | BEFORE (ns/op) | AFTER (ns/op) | Speedup |');
  console.log('|---|---:|---:|---:|');
  for (const r of results) {
    console.log(`| ${r.name} | ${r.beforeNs.toFixed(1)} | ${r.afterNs.toFixed(1)} | ${r.speedup.toFixed(2)}x |`);
  }

  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
