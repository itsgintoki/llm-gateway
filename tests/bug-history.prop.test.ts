import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fc from 'fast-check';
import crypto from 'node:crypto';
import request from 'supertest';
import express from 'express';
import cors from 'cors';

// Ensure DATABASE_URL exists before importing app/db modules in offline environments
vi.hoisted(() => {
  process.env.NODE_ENV = 'test';
  process.env.FALLBACK_MODE = 'mock';
  process.env.DATABASE_URL ||= 'postgresql://postgres:postgres@localhost:5432/llm_gateway';
});

import { app } from '../src/app.js';
import { env, pool, db } from '../src/db/index.js';
import { hashKey } from '../src/utils/crypto.js';
import {
  MODEL_PRICING,
  PRIMARY_MODEL,
  FALLBACK_MODEL,
  estimateInputTokens,
  estimateWorstCaseReservationMicroUsd,
  calculateActualCostMicroUsd,
} from '../src/config/pricing.js';
import {
  executeChatCompletion,
  getCircuitBreakerStatus,
  resetCircuitBreaker,
  UpstreamProviderError,
} from '../src/services/llm.service.js';
import {
  authenticateAndReserve,
  settleReservation,
  releaseReservation,
  reclaimStaleReservations,
  BudgetExceededError,
  UnauthorizedError,
} from '../src/services/budget.service.js';

describe('Historical Bug Regression & Invariant Property Tests', () => {
  const originalEnv = { ...env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetCircuitBreaker();
    Object.assign(env, originalEnv);
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetCircuitBreaker();
    Object.assign(env, originalEnv);
    globalThis.fetch = originalFetch;
  });

  // 1. Commit 4f0335b: CORS origin restriction
  describe('Commit 4f0335b — CORS origin allowlist enforcement', () => {
    it('only emits Access-Control-Allow-Origin for configured trimmed origins, never * or unlisted origins', async () => {
      const originArb = fc.webUrl({ validSchemes: ['http', 'https'] }).map((u) => new URL(u).origin);

      await fc.assert(
        fc.asyncProperty(
          fc.array(originArb, { minLength: 0, maxLength: 4 }),
          originArb,
          fc.boolean(),
          async (configured, reqOrigin, useFirstAllowed) => {
            const corsCsv = configured.map((o) => `  ${o}  `).join(' , ');
            const allowed = new Set(corsCsv.split(',').map((s) => s.trim()).filter(Boolean));
            const testOrigin = useFirstAllowed && configured.length > 0 ? configured[0]! : reqOrigin;

            const testApp = express();
            const mw = cors({
              origin: allowed.size > 0 ? (o, cb) => cb(null, !o || allowed.has(o)) : false,
            });
            testApp.use((req, res, next) => (req.headers.origin ? mw(req, res, next) : next()));
            testApp.get('/ping', (_req, res) => res.json({ ok: true }));

            // Browser request with Origin
            const browserRes = await request(testApp).get('/ping').set('Origin', testOrigin);
            expect(browserRes.status).toBe(200);
            const acao = browserRes.headers['access-control-allow-origin'];
            expect(acao).not.toBe('*');
            if (allowed.has(testOrigin)) {
              expect(acao).toBe(testOrigin);
            } else {
              expect(acao).toBeUndefined();
            }

            // Server-to-server request without Origin always succeeds without ACAO header
            const s2sRes = await request(testApp).get('/ping');
            expect(s2sRes.status).toBe(200);
            expect(s2sRes.headers['access-control-allow-origin']).toBeUndefined();
          }
        ),
        { numRuns: 30 }
      );
    });

    it('live gateway app blocks arbitrary disallowed browser Origin headers', async () => {
      const res = await request(app).get('/').set('Origin', 'https://untrusted-attacker.example');
      expect(res.status).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  // 2. Commit 8e0aa7c: Mock mode alignment across primary and fallback
  describe('Commit 8e0aa7c — Mock mode alignment for primary & fallback', () => {
    it('runs both primary and fallback deterministically in mock/test mode regardless of API key prefixes', async () => {
      const fetchSpy = vi.fn(() => {
        throw new Error('fetch must not be called in mock/test mode');
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 0, maxLength: 30 }),
          fc.string({ minLength: 0, maxLength: 30 }),
          fc.boolean(),
          fc.boolean(),
          async (groqSuffix, geminiSuffix, useGskPrefix, simulateFail) => {
            resetCircuitBreaker();
            env.NODE_ENV = 'test';
            env.FALLBACK_MODE = 'mock';
            env.GROQ_API_KEY = useGskPrefix ? `gsk_${groqSuffix}` : groqSuffix;
            env.GEMINI_API_KEY = `AIza${geminiSuffix}`;

            const res = await executeChatCompletion(
              { messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 },
              simulateFail
            );

            expect(fetchSpy).not.toHaveBeenCalled();
            expect(res.fallbackTriggered).toBe(simulateFail);
            expect(res.providerUsed).toBe(simulateFail ? 'gemini-fallback' : 'groq');
            expect(res.actualModel).toBe(simulateFail ? FALLBACK_MODEL : PRIMARY_MODEL);
            expect(res.costMicroUsd).toBeGreaterThanOrEqual(0);
          }
        ),
        { numRuns: 10 }
      );
    });
  });

  // 3. Commits 62c41c8, 6df2f21, 12f3206, a9a26af: Pricing, model-aware worst-case & UTF-8 estimation
  describe('Commits 62c41c8 / 12f3206 / a9a26af — Pricing monotonicity & worst-case dominance', () => {
    const knownModels = Object.keys(MODEL_PRICING);

    it('calculateActualCostMicroUsd is integer, non-negative, monotonic, and safe on negative/NaN inputs', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(...knownModels, 'unknown-model'),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.integer({ min: 0, max: 10_000 }),
          fc.integer({ min: 0, max: 10_000 }),
          (model, p, c, dp, dc) => {
            const cost1 = calculateActualCostMicroUsd(model, p, c);
            const cost2 = calculateActualCostMicroUsd(model, p + dp, c + dc);
            expect(Number.isInteger(cost1)).toBe(true);
            expect(cost1).toBeGreaterThanOrEqual(0);
            expect(cost2).toBeGreaterThanOrEqual(cost1);
            expect(calculateActualCostMicroUsd(model, -100, Number.NaN)).toBe(0);
          }
        ),
        { numRuns: 200 }
      );
    });

    it('estimateInputTokens dominates UTF-8 byte length across ASCII, CJK, Devanagari, Emoji, and dense JSON', () => {
      const multiScriptArb = fc.oneof(
        fc.string({ minLength: 1, maxLength: 300 }),
        fc.constant('{"a":1,"b":[2,3],"c":"你好世界नमस्ते🚀🔥"}'),
        fc.array(fc.constantFrom('你', '好', 'न', 'म', '🚀', '{', '}', ':', '"'), { minLength: 1, maxLength: 100 }).map((a) => a.join(''))
      );

      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              role: fc.constantFrom('system', 'user', 'assistant'),
              content: multiScriptArb,
            }),
            { minLength: 1, maxLength: 8 }
          ),
          (messages) => {
            const est = estimateInputTokens(messages);
            const rawBytes = messages.reduce((sum, m) => sum + Buffer.byteLength(m.content, 'utf8'), 0);
            expect(est).toBeGreaterThanOrEqual(rawBytes + 20);
          }
        ),
        { numRuns: 150 }
      );
    });

    it('estimateWorstCaseReservationMicroUsd >= calculateActualCostMicroUsd for any known or unknown model and fallback', () => {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              role: fc.constantFrom('system', 'user', 'assistant'),
              content: fc.string({ minLength: 1, maxLength: 200 }),
            }),
            { minLength: 1, maxLength: 5 }
          ),
          fc.integer({ min: 1, max: 4096 }),
          fc.constantFrom(...knownModels, 'unknown-future-model'),
          fc.boolean(),
          fc.double({ min: 0, max: 1, noNaN: true }),
          fc.double({ min: 0, max: 1, noNaN: true }),
          (messages, maxTokens, requestedModel, usedFallback, inFrac, outFrac) => {
            const estInput = estimateInputTokens(messages);
            const promptTokens = Math.floor(estInput * inFrac);
            const completionTokens = Math.floor(maxTokens * outFrac);

            const reserved = estimateWorstCaseReservationMicroUsd(messages, maxTokens, requestedModel);
            const usedModel = usedFallback
              ? FALLBACK_MODEL
              : MODEL_PRICING[requestedModel]
                ? requestedModel
                : knownModels[Math.floor(inFrac * knownModels.length) % knownModels.length]!;

            const actual = calculateActualCostMicroUsd(usedModel, promptTokens, completionTokens);
            expect(reserved).toBeGreaterThanOrEqual(actual);
            expect(reserved).toBeGreaterThanOrEqual(1);
          }
        ),
        { numRuns: 200 }
      );
    });

    it('expensive models reserve strictly more than cheaper models for identical payloads', () => {
      fc.assert(
        fc.property(
          fc.string({ minLength: 1, maxLength: 200 }),
          fc.integer({ min: 100, max: 4096 }),
          (content, maxTokens) => {
            const msgs = [{ role: 'user' as const, content }];
            const cheap = estimateWorstCaseReservationMicroUsd(msgs, maxTokens, PRIMARY_MODEL);
            const expensive = estimateWorstCaseReservationMicroUsd(msgs, maxTokens, 'openai/gpt-oss-120b');
            expect(expensive).toBeGreaterThan(cheap);
          }
        ),
        { numRuns: 100 }
      );
    });
  });

  // 4. Commit a9a26af + Pillar 4: Circuit breaker, retry policy, fail-fast 400/422/499, and HALF_OPEN single-probe guard
  describe('Commit a9a26af + Pillar 4 — Circuit breaker & retry/fallback invariants', () => {
    const makeOkResponse = (model: string) =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    it('400/422 fail fast with 1 primary call, 0 retries, 0 fallback calls, and never trip circuit breaker', async () => {
      await fc.assert(
        fc.asyncProperty(fc.constantFrom(400, 422), fc.integer({ min: 1, max: 5 }), async (status, repeats) => {
          resetCircuitBreaker();
          env.NODE_ENV = 'production';
          env.FALLBACK_MODE = 'live';
          env.GROQ_API_KEY = 'gsk_live_test';
          env.GEMINI_API_KEY = 'AIza_live_test';

          let calls = 0;
          globalThis.fetch = vi.fn(async () => {
            calls += 1;
            return new Response('bad request', { status });
          }) as unknown as typeof fetch;

          for (let i = 0; i < repeats; i++) {
            await expect(
              executeChatCompletion({ messages: [{ role: 'user', content: 'hi' }] })
            ).rejects.toMatchObject({ statusCode: status });
          }

          expect(calls).toBe(repeats);
          expect(getCircuitBreakerStatus().state).toBe('CLOSED');
          expect(getCircuitBreakerStatus().failures).toBe(0);
        }),
        { numRuns: 10 }
      );
    });

    it('retries transient errors once, trips OPEN after 3 consecutive failures, and fast-routes when OPEN', async () => {
      vi.useFakeTimers();

      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom('ok', 'transient', 'transient_then_ok'), { minLength: 1, maxLength: 8 }),
          fc.constantFrom(429, 500, 502, 503, 504),
          async (outcomes, errStatus) => {
            resetCircuitBreaker();
            env.NODE_ENV = 'production';
            env.FALLBACK_MODE = 'live';
            env.GROQ_API_KEY = 'gsk_live_test';
            env.GEMINI_API_KEY = 'AIza_live_test';

            let expectedFailures = 0;
            let expectedState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';

            for (const outcome of outcomes) {
              let groqCalls = 0;
              let geminiCalls = 0;

              globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
                const u = String(url);
                if (u.includes('groq.com')) {
                  groqCalls += 1;
                  if (outcome === 'ok' || (outcome === 'transient_then_ok' && groqCalls === 2)) {
                    return makeOkResponse(PRIMARY_MODEL);
                  }
                  return new Response('err', { status: errStatus });
                }
                geminiCalls += 1;
                return makeOkResponse(FALLBACK_MODEL);
              }) as unknown as typeof fetch;

              const promise = executeChatCompletion({ messages: [{ role: 'user', content: 'hi' }] });
              await vi.runAllTimersAsync();
              const res = await promise;

              if (expectedState === 'OPEN') {
                expect(groqCalls).toBe(0);
                expect(geminiCalls).toBe(1);
                expect(res.fallbackTriggered).toBe(true);
              } else if (outcome === 'ok') {
                expect(groqCalls).toBe(1);
                expect(geminiCalls).toBe(0);
                expectedFailures = 0;
                expectedState = 'CLOSED';
              } else if (outcome === 'transient_then_ok') {
                expect(groqCalls).toBe(2);
                expect(geminiCalls).toBe(0);
                expectedFailures = 0;
                expectedState = 'CLOSED';
              } else {
                expect(groqCalls).toBe(2);
                expect(geminiCalls).toBe(1);
                expect(res.fallbackTriggered).toBe(true);
                expectedFailures += 1;
                if (expectedFailures >= 3) expectedState = 'OPEN';
              }
              expect(getCircuitBreakerStatus().state).toBe(expectedState);
            }
          }
        ),
        { numRuns: 20 }
      );
    });

    it('HALF_OPEN permits at most 1 concurrent probe to Primary (no thundering herd) and never wedges on 400/499', async () => {
      vi.useFakeTimers();

      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 2, max: 8 }), fc.boolean(), async (concurrency, probeSucceeds) => {
          resetCircuitBreaker();
          env.NODE_ENV = 'production';
          env.FALLBACK_MODE = 'live';
          env.GROQ_API_KEY = 'gsk_live_test';
          env.GEMINI_API_KEY = 'AIza_live_test';

          // Trip circuit OPEN with 3 failed requests
          globalThis.fetch = vi.fn(async (url: string | URL | Request) =>
            String(url).includes('groq.com')
              ? new Response('down', { status: 503 })
              : makeOkResponse(FALLBACK_MODEL)
          ) as unknown as typeof fetch;

          for (let i = 0; i < 3; i++) {
            const p = executeChatCompletion({ messages: [{ role: 'user', content: 'trip' }] });
            await vi.runAllTimersAsync();
            await p;
          }
          expect(getCircuitBreakerStatus().state).toBe('OPEN');

          // Advance past 30s cooldown -> eligible for HALF_OPEN
          await vi.advanceTimersByTimeAsync(30_001);
          expect(getCircuitBreakerStatus().state).toBe('HALF_OPEN');

          let groqCalls = 0;
          let releaseProbe!: () => void;
          const probeGate = new Promise<void>((r) => {
            releaseProbe = r;
          });

          globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
            if (String(url).includes('groq.com')) {
              groqCalls += 1;
              await probeGate;
              return probeSucceeds ? makeOkResponse(PRIMARY_MODEL) : new Response('still down', { status: 503 });
            }
            return makeOkResponse(FALLBACK_MODEL);
          }) as unknown as typeof fetch;

          // Launch N concurrent requests while probe is pending
          const promises = Array.from({ length: concurrency }, () =>
            executeChatCompletion({ messages: [{ role: 'user', content: 'probe' }] })
          );

          // Flush microtasks so all N requests hit tryAcquirePrimary & non-probe ones finish via fallback
          await Promise.resolve();
          await Promise.resolve();

          expect(groqCalls).toBe(1); // STRICT single probe in HALF_OPEN!

          releaseProbe();
          await vi.runAllTimersAsync();
          const results = await Promise.all(promises);

          expect(groqCalls).toBe(probeSucceeds ? 1 : 2); // 1 probe (+1 retry if probe failed transiently)
          expect(getCircuitBreakerStatus().state).toBe(probeSucceeds ? 'CLOSED' : 'OPEN');
          expect(results.filter((r) => !r.fallbackTriggered).length).toBe(probeSucceeds ? 1 : 0);

          // Also verify a 400 client error on a HALF_OPEN probe does not wedge halfOpenInFlight
          if (!probeSucceeds) {
            await vi.advanceTimersByTimeAsync(30_001);
            globalThis.fetch = vi.fn(async () => new Response('bad', { status: 400 })) as unknown as typeof fetch;
            await expect(executeChatCompletion({ messages: [{ role: 'user', content: 'bad' }] })).rejects.toMatchObject({ statusCode: 400 });
            globalThis.fetch = vi.fn(async () => makeOkResponse(PRIMARY_MODEL)) as unknown as typeof fetch;
            const recovered = await executeChatCompletion({ messages: [{ role: 'user', content: 'recover' }] });
            expect(recovered.fallbackTriggered).toBe(false);
            expect(getCircuitBreakerStatus().state).toBe('CLOSED');
          }
        }),
        { numRuns: 10 }
      );
    });

    it('aborts immediately with 499 when clientSignal aborts before or during retry sleep', async () => {
      env.NODE_ENV = 'production';
      env.FALLBACK_MODE = 'live';
      env.GROQ_API_KEY = 'gsk_live_test';
      env.GEMINI_API_KEY = 'AIza_live_test';

      const ac1 = new AbortController();
      ac1.abort();
      await expect(
        executeChatCompletion({ messages: [{ role: 'user', content: 'hi' }] }, false, ac1.signal)
      ).rejects.toMatchObject({ statusCode: 499 });

      const ac2 = new AbortController();
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls += 1;
        setTimeout(() => ac2.abort(), 10);
        return new Response('rate limit', { status: 429 });
      }) as unknown as typeof fetch;

      await expect(
        executeChatCompletion({ messages: [{ role: 'user', content: 'hi' }] }, false, ac2.signal)
      ).rejects.toMatchObject({ statusCode: 499 });
      expect(calls).toBe(1);
    });
  });

  // 5. Commit a9a26af + Pillar 4: Orphaned reservation TTL reclamation vs late settle/release race
  describe('Commit a9a26af + Pillar 4 — Atomic reservation / settle / release / reclaim invariants', () => {
    it('never double-decrements reserved_micro_usd or drives it negative across arbitrary reserve/settle/release/reclaim interleavings', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 100, max: 5000 }),
          fc.array(
            fc.record({
              op: fc.constantFrom('reserve', 'settle', 'release', 'reclaim', 'tick'),
              slot: fc.integer({ min: 0, max: 3 }),
              amount: fc.integer({ min: 1, max: 600 }),
              actualFrac: fc.double({ min: 0, max: 1, noNaN: true }),
              dtMs: fc.integer({ min: 1000, max: 70_000 }),
            }),
            { minLength: 1, maxLength: 30 }
          ),
          async (budgetLimit, actions) => {
            let nowMs = 1_700_000_000_000;
            vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

            const key = {
              id: '00000000-0000-4000-8000-000000000001',
              key_hash: hashKey('rok_prop_test_key'),
              key_prefix: 'rok_prop_t',
              name: 'prop-key',
              budget_limit_micro_usd: budgetLimit,
              spent_micro_usd: 0,
              reserved_micro_usd: 0,
              is_active: true,
            };
            const inFlight = new Map<string, { id: string; key_id: string; amount_micro_usd: number; expires_at: number }>();
            let idCounter = 0;

            // Mock pool.query with faithful interpreter for budget.service.ts SQL CTEs
            vi.spyOn(pool, 'query').mockImplementation((async (sqlText: string, params: unknown[] = []) => {
              if (sqlText.includes('FOR UPDATE')) {
                const [kHash, amt, expiresAt] = params as [string, number, Date];
                if (kHash !== key.key_hash) return { rows: [] };
                const canReserve = key.is_active && key.spent_micro_usd + key.reserved_micro_usd + amt <= key.budget_limit_micro_usd;
                let reservationId: string | null = null;
                if (canReserve) {
                  key.reserved_micro_usd += amt;
                  reservationId = `00000000-0000-4000-8000-${String(++idCounter).padStart(12, '0')}`;
                  inFlight.set(reservationId, { id: reservationId, key_id: key.id, amount_micro_usd: amt, expires_at: expiresAt.getTime() });
                }
                return { rows: [{ ...key, reservation_id: reservationId }] };
              }
              if (sqlText.includes('INSERT INTO usage_logs')) {
                const [resId, kId, legacyAmt, actual] = params as [string | null, string, number, number];
                let deduct = 0;
                if (resId !== null) {
                  const row = inFlight.get(resId);
                  if (row && row.key_id === kId) {
                    inFlight.delete(resId);
                    deduct = row.amount_micro_usd;
                  }
                } else {
                  deduct = legacyAmt;
                }
                key.reserved_micro_usd = Math.max(0, key.reserved_micro_usd - deduct);
                key.spent_micro_usd += actual;
                return { rows: [] };
              }
              if (sqlText.includes('DELETE FROM in_flight_reservations WHERE id = $1::uuid')) {
                const [resId, kId, legacyAmt] = params as [string | null, string, number];
                let deduct = 0;
                if (resId !== null) {
                  const row = inFlight.get(resId);
                  if (row && row.key_id === kId) {
                    inFlight.delete(resId);
                    deduct = row.amount_micro_usd;
                  }
                } else {
                  deduct = legacyAmt;
                }
                key.reserved_micro_usd = Math.max(0, key.reserved_micro_usd - deduct);
                return { rows: [] };
              }
              if (sqlText.includes('WHERE expires_at <= $1')) {
                const [cutoff] = params as [Date];
                const cutoffMs = cutoff.getTime();
                let count = 0;
                let total = 0;
                for (const [id, row] of Array.from(inFlight.entries())) {
                  if (row.expires_at <= cutoffMs) {
                    inFlight.delete(id);
                    count += 1;
                    total += row.amount_micro_usd;
                  }
                }
                key.reserved_micro_usd = Math.max(0, key.reserved_micro_usd - total);
                return { rows: [{ reclaimed_count: count, restored_micro_usd: total }] };
              }
              return { rows: [] };
            }) as unknown as typeof pool.query);

            const handles: Array<{ reservationId: string; reservedMicroUsd: number; reclaimedOrDone: boolean } | undefined> = [];

            for (const act of actions) {
              if (act.op === 'tick') {
                nowMs += act.dtMs;
              } else if (act.op === 'reserve') {
                try {
                  const res = await authenticateAndReserve('rok_prop_test_key', act.amount, 60);
                  handles[act.slot] = { reservationId: res.reservationId, reservedMicroUsd: res.reservedMicroUsd, reclaimedOrDone: false };
                } catch (err) {
                  expect(err).toBeInstanceOf(BudgetExceededError);
                }
              } else if (act.op === 'settle') {
                const h = handles[act.slot];
                if (h) {
                  const wasActiveBefore = inFlight.has(h.reservationId);
                  const actual = wasActiveBefore ? Math.floor(h.reservedMicroUsd * act.actualFrac) : 0;
                  await settleReservation(
                    key.id,
                    h.reservedMicroUsd,
                    actual,
                    {
                      requestId: 'req',
                      requestedModel: PRIMARY_MODEL,
                      actualModel: PRIMARY_MODEL,
                      providerUsed: 'groq',
                      fallbackTriggered: false,
                      fallbackReason: null,
                      promptTokens: 1,
                      completionTokens: 1,
                      costMicroUsd: actual,
                      latencyMs: 1,
                      statusCode: 200,
                    },
                    h.reservationId
                  );
                }
              } else if (act.op === 'release') {
                const h = handles[act.slot];
                if (h) {
                  await releaseReservation(key.id, h.reservedMicroUsd, h.reservationId);
                }
              } else if (act.op === 'reclaim') {
                await reclaimStaleReservations();
              }

              // Core Invariants after EVERY step:
              const activeSum = Array.from(inFlight.values()).reduce((s, r) => s + r.amount_micro_usd, 0);
              expect(key.reserved_micro_usd).toBe(activeSum);
              expect(key.reserved_micro_usd).toBeGreaterThanOrEqual(0);
              expect(key.spent_micro_usd).toBeGreaterThanOrEqual(0);
              expect(key.spent_micro_usd + key.reserved_micro_usd).toBeLessThanOrEqual(key.budget_limit_micro_usd);
            }
          }
        ),
        { numRuns: 50 }
      );
    });
  });

  // 6. Commits 7535d50, d719105, 74a1167, 9d734eb: HTTP contracts, validation, health, usage & hashKey cache
  describe('Commits 7535d50 / d719105 / 74a1167 / 9d734eb — HTTP contracts, validation & crypto cache', () => {
    it('hashKey matches raw SHA-256 across trimming and >4096 cache eviction', () => {
      fc.assert(
        fc.property(fc.string({ minLength: 1, maxLength: 64 }), fc.constantFrom('', ' ', '\t ', '  \n'), (core, pad) => {
          const expected = crypto.createHash('sha256').update(core.trim()).digest('hex');
          expect(hashKey(core)).toBe(expected);
          expect(hashKey(`${pad}${core}${pad}`)).toBe(expected);
        }),
        { numRuns: 200 }
      );
      for (let i = 0; i < 4200; i++) {
        const k = `rok_evict_${i}`;
        expect(hashKey(k)).toBe(crypto.createHash('sha256').update(k).digest('hex'));
      }
    });

    it('GET / returns 200 overview and GET /health reflects DB health & live circuit breaker state', async () => {
      const rootRes = await request(app).get('/');
      expect(rootRes.status).toBe(200);
      expect(rootRes.body.status).toBe('operational');

      vi.spyOn(pool, 'query').mockResolvedValueOnce({ rows: [{ '?column?': 1 }] } as never);
      const okRes = await request(app).get('/health');
      expect(okRes.status).toBe(200);
      expect(okRes.body.status).toBe('ok');
      expect(okRes.body.circuit_breaker).toBe('CLOSED');

      await fc.assert(
        fc.asyncProperty(fc.string({ minLength: 1, maxLength: 40 }), async (errMsg) => {
          vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error(errMsg) as never);
          const badRes = await request(app).get('/health');
          expect(badRes.status).toBe(503);
          expect(badRes.body.status).toBe('unhealthy');
          expect(badRes.body.database).toBe('unreachable');
          expect(badRes.body.error).toBe(errMsg);
        }),
        { numRuns: 10 }
      );
    });

    it('rejects arbitrary malformed Authorization headers (401) and invalid chat payloads (400)', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof(
            fc.constant(undefined),
            fc.constant(''),
            fc.constant('Bearer '),
            fc.string({ minLength: 1, maxLength: 20 }).filter((s) => !s.startsWith('Bearer '))
          ),
          async (authHeader) => {
            const req = request(app).post('/v1/chat/completions');
            if (authHeader !== undefined) req.set('Authorization', authHeader);
            const res = await req.send({ messages: [{ role: 'user', content: 'hi' }] });
            expect(res.status).toBe(401);
            expect(res.body.error.code).toBe('unauthorized');
          }
        ),
        { numRuns: 15 }
      );

      const invalidPayloads = [
        { messages: [{ role: 'user', content: 'hi' }], stream: true },
        { messages: [] },
        { messages: [{ role: 'user', content: '' }] },
        { messages: [{ role: 'invalid', content: 'hi' }] },
        { messages: [{ role: 'user', content: 'hi' }], max_tokens: 0 },
        { messages: [{ role: 'user', content: 'hi' }], max_tokens: 5000 },
        { messages: [{ role: 'user', content: 'hi' }], max_tokens: 12.5 },
        { messages: [{ role: 'user', content: 'hi' }], temperature: -0.1 },
        { messages: [{ role: 'user', content: 'hi' }], temperature: 2.5 },
      ];

      for (const body of invalidPayloads) {
        const res = await request(app)
          .post('/v1/chat/completions')
          .set('Authorization', 'Bearer rok_valid_format_key')
          .send(body);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('invalid_request_error');
        expect(Array.isArray(res.body.error.details)).toBe(true);
      }
    });

    it('GET /v1/usage enforces ?key= security advisory and SQL aggregate count > 20', async () => {
      let queryCall = 0;
      vi.spyOn(db, 'select').mockImplementation((() => {
        queryCall += 1;
        const callNum = queryCall;
        const chain: Record<string, unknown> = {
          from: () => chain,
          where: () => (callNum === 2 ? Promise.resolve([{ total: 42, fallbacks: 7 }]) : chain),
          orderBy: () => chain,
          limit: () =>
            Promise.resolve(
              callNum === 1
                ? [{ id: 'k1', name: 'test-key', keyPrefix: 'rok_test_k', budgetLimitMicroUsd: 1000, spentMicroUsd: 250, reservedMicroUsd: 50, isActive: true }]
                : Array.from({ length: 20 }, (_, i) => ({ id: `l${i}` }))
            ),
        };
        return chain;
      }) as unknown as typeof db.select);

      const qRes = await request(app).get('/v1/usage?key=rok_test_key_123');
      expect(qRes.status).toBe(200);
      expect(qRes.headers['x-security-advisory']).toContain('discouraged');
      expect(qRes.body.total_requests).toBe(42);
      expect(qRes.body.fallback_count).toBe(7);
      expect(qRes.body.recent_logs.length).toBe(20);
      expect(qRes.body.remaining_micro_usd).toBe(700);
      expect(qRes.body.spend_usd_formatted).toBe('$0.000250');

      queryCall = 0;
      const hRes = await request(app).get('/v1/usage').set('Authorization', 'Bearer rok_test_key_123');
      expect(hRes.status).toBe(200);
      expect(hRes.headers['x-security-advisory']).toBeUndefined();
    });

    it('authenticateAndReserve throws UnauthorizedError for inactive/missing keys', async () => {
      vi.spyOn(pool, 'query').mockResolvedValueOnce({ rows: [] } as never);
      await expect(authenticateAndReserve('rok_missing', 100)).rejects.toBeInstanceOf(UnauthorizedError);

      vi.spyOn(pool, 'query').mockResolvedValueOnce({ rows: [{ is_active: false }] } as never);
      await expect(authenticateAndReserve('rok_inactive', 100)).rejects.toBeInstanceOf(UnauthorizedError);
    });
  });
});
