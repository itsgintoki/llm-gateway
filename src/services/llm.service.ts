import { env } from '../db/index.js';
import { PRIMARY_MODEL, FALLBACK_MODEL, estimateInputTokens, calculateActualCostMicroUsd } from '../config/pricing.js';

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface ChatCompletionRequest { model?: string; messages: ChatMessage[]; max_tokens?: number; temperature?: number; stream?: false }
export interface GatewayMetadata { provider_used: 'groq' | 'gemini-fallback'; fallback_triggered: boolean; cost_micro_usd: number; latency_ms: number }
export interface ProviderChatResponse {
  id: string; object: string; created: number; model: string;
  choices: Array<{ index: number; message: { role: string; content: string }; finish_reason: string }>;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  x_gateway: GatewayMetadata;
}

export class UpstreamProviderError extends Error {
  constructor(public readonly statusCode: number, public readonly provider: string, message: string, public readonly isTransient = false) {
    super(`[${provider}] HTTP ${statusCode}: ${message}`);
    this.name = 'UpstreamProviderError';
  }
}

export interface CircuitBreakerState { failures: number; state: 'CLOSED' | 'OPEN' | 'HALF_OPEN'; nextAttemptTime: number }

const cb: CircuitBreakerState & { halfOpenInFlight: boolean } = { failures: 0, state: 'CLOSED', nextAttemptTime: 0, halfOpenInFlight: false };

export const getCircuitBreakerStatus = (): Readonly<CircuitBreakerState> => ({
  failures: cb.failures,
  state: cb.state === 'OPEN' && Date.now() >= cb.nextAttemptTime ? 'HALF_OPEN' : cb.state,
  nextAttemptTime: cb.nextAttemptTime,
});

export const resetCircuitBreaker = (): void => { cb.failures = 0; cb.state = 'CLOSED'; cb.nextAttemptTime = 0; cb.halfOpenInFlight = false; };

function tryAcquirePrimary(simFail: boolean): 'ALLOW' | 'PROBE' | 'OPEN' {
  if (simFail || cb.state === 'CLOSED') return 'ALLOW';
  if (cb.state === 'OPEN') {
    if (Date.now() < cb.nextAttemptTime) return 'OPEN';
    cb.state = 'HALF_OPEN';
    cb.halfOpenInFlight = true;
    return 'PROBE';
  }
  if (cb.halfOpenInFlight) return 'OPEN';
  cb.halfOpenInFlight = true;
  return 'PROBE';
}

const isTransientStatus = (s: number) => s === 429 || s === 500 || s === 502 || s === 503 || s === 504;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(new UpstreamProviderError(499, 'client', 'Client closed request before completion', false));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new UpstreamProviderError(499, 'client', 'Client closed request before completion', false)); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function callProvider(isPrimary: boolean, payload: ChatCompletionRequest, simFail: boolean, clientSignal?: AbortSignal): Promise<ProviderChatResponse> {
  if (isPrimary && simFail) throw new UpstreamProviderError(503, 'groq', 'Simulated primary failure via x-simulate-primary-failure header', true);
  if (clientSignal?.aborted) throw new UpstreamProviderError(499, 'client', 'Client closed request before completion', false);

  const isMock = isPrimary
    ? env.FALLBACK_MODE === 'mock' || !env.GROQ_API_KEY || env.GROQ_API_KEY === 'mock_groq_key' || !env.GROQ_API_KEY.startsWith('gsk_') || env.NODE_ENV === 'test'
    : env.FALLBACK_MODE === 'mock' || !env.GEMINI_API_KEY || env.GEMINI_API_KEY === 'mock_gemini_key' || env.NODE_ENV === 'test';
  const model = isPrimary ? payload.model || PRIMARY_MODEL : FALLBACK_MODEL;
  const providerUsed: 'groq' | 'gemini-fallback' = isPrimary ? 'groq' : 'gemini-fallback';

  if (isMock) {
    if (isPrimary) await sleepWithAbort(50, clientSignal);
    const promptTokens = Math.max(10, estimateInputTokens(payload.messages) - 20);
    const completionTokens = Math.min(payload.max_tokens ?? 512, isPrimary ? 24 : 18);
    const now = Date.now();
    return {
      id: `chatcmpl-${isPrimary ? 'groq' : 'gemini'}-${now}`, object: 'chat.completion', created: Math.floor(now / 1000), model,
      choices: [{ index: 0, message: { role: 'assistant', content: isPrimary ? 'Hello! I am Qwen served via Groq.' : 'Hello! This is a fallback response from Gemini 3.1 Flash Lite.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
      x_gateway: { provider_used: providerUsed, fallback_triggered: !isPrimary, cost_micro_usd: 0, latency_ms: 0 },
    };
  }

  const timeoutMs = isPrimary ? 8000 : 10000;
  const endpoint = isPrimary ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
  const apiKey = isPrimary ? env.GROQ_API_KEY : env.GEMINI_API_KEY;
  const provider = isPrimary ? 'groq' : 'gemini';
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), timeoutMs);
  const signal = clientSignal ? AbortSignal.any([ctrl.signal, clientSignal]) : ctrl.signal;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages: payload.messages, max_tokens: payload.max_tokens ?? 512, temperature: payload.temperature ?? 0.7, stream: false }),
      signal,
    });
    clearTimeout(tid);
    if (!res.ok) throw new UpstreamProviderError(res.status, provider, (await res.text().catch(() => '')) || res.statusText, isTransientStatus(res.status));
    const data = (await res.json()) as Omit<ProviderChatResponse, 'x_gateway'>;
    return { ...data, x_gateway: { provider_used: providerUsed, fallback_triggered: !isPrimary, cost_micro_usd: 0, latency_ms: 0 } };
  } catch (err: unknown) {
    clearTimeout(tid);
    if (err instanceof UpstreamProviderError) throw err;
    if (clientSignal?.aborted) throw new UpstreamProviderError(499, 'client', 'Client closed request before completion', false);
    const isTimeout = (err as Error).name === 'AbortError';
    throw new UpstreamProviderError(isTimeout ? 504 : 502, provider, isTimeout ? `${isPrimary ? 'Request' : 'Fallback request'} timed out after ${timeoutMs}ms` : (err as Error).message, true);
  }
}

export async function executeChatCompletion(payload: ChatCompletionRequest, simulatePrimaryFailure = false, clientSignal?: AbortSignal) {
  const startTime = Date.now();
  let fallbackTriggered = false;
  let fallbackReason: string | null = null;
  let response: ProviderChatResponse;

  const slot = tryAcquirePrimary(simulatePrimaryFailure);
  if (slot === 'OPEN') {
    fallbackTriggered = true;
    fallbackReason = `Primary provider circuit breaker is ${cb.state} (${cb.failures} consecutive failures). Fast-routed directly to fallback.`;
    try { response = await callProvider(false, payload, false, clientSignal); }
    catch (e) {
      if ((e as UpstreamProviderError).statusCode === 499) throw e;
      throw new UpstreamProviderError(502, 'gateway', `Primary circuit breaker OPEN and fallback failed: ${(e as Error).message}`);
    }
  } else {
    const isProbe = slot === 'PROBE';
    const onOk = () => { cb.failures = 0; cb.state = 'CLOSED'; if (isProbe) cb.halfOpenInFlight = false; };
    const onFail = () => {
      cb.failures += 1;
      if (cb.failures >= 3 || cb.state === 'HALF_OPEN') { cb.state = 'OPEN'; cb.nextAttemptTime = Date.now() + 30_000; }
      if (isProbe) cb.halfOpenInFlight = false;
    };

    try {
      response = await callProvider(true, payload, simulatePrimaryFailure, clientSignal);
      onOk();
    } catch (primaryErr: unknown) {
      const err = primaryErr as UpstreamProviderError;
      if (err.statusCode === 499 || err.statusCode === 400 || err.statusCode === 422) {
        if (isProbe) cb.halfOpenInFlight = false;
        throw err;
      }
      let retryOk = false;
      if (err.isTransient) {
        try {
          await sleepWithAbort(250, clientSignal);
          response = await callProvider(true, payload, simulatePrimaryFailure, clientSignal);
          retryOk = true;
          onOk();
        } catch (retryErr: unknown) {
          const rErr = retryErr as UpstreamProviderError;
          if (rErr.statusCode === 499 || rErr.statusCode === 400 || rErr.statusCode === 422) {
            if (isProbe) cb.halfOpenInFlight = false;
            throw rErr;
          }
          onFail();
          fallbackReason = rErr.message;
        }
      } else {
        if (isProbe) cb.halfOpenInFlight = false;
        fallbackReason = err.message;
      }

      if (!retryOk) {
        fallbackTriggered = true;
        fallbackReason = fallbackReason || err.message;
        try { response = await callProvider(false, payload, false, clientSignal); }
        catch (fallbackErr: unknown) {
          if ((fallbackErr as UpstreamProviderError).statusCode === 499) throw fallbackErr;
          throw new UpstreamProviderError(502, 'gateway', `All LLM providers failed. Primary: ${fallbackReason}. Fallback: ${(fallbackErr as Error).message}`);
        }
      }
    }
  }

  const latencyMs = Date.now() - startTime;
  const actualModel = response!.model;
  const providerUsed: 'groq' | 'gemini-fallback' = fallbackTriggered ? 'gemini-fallback' : 'groq';
  const promptTokens = Math.max(0, Math.trunc(response!.usage?.prompt_tokens ?? 0));
  const completionTokens = Math.max(0, Math.trunc(response!.usage?.completion_tokens ?? 0));
  const costMicroUsd = calculateActualCostMicroUsd(actualModel, promptTokens, completionTokens);
  response!.x_gateway = { provider_used: providerUsed, fallback_triggered: fallbackTriggered, cost_micro_usd: costMicroUsd, latency_ms: latencyMs };
  return { response: response!, actualModel, providerUsed, fallbackTriggered, fallbackReason, promptTokens, completionTokens, costMicroUsd, latencyMs };
}
