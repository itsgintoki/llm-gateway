export interface ModelPricing { inputMicroUsdPer1M: number; outputMicroUsdPer1M: number }

export const MODEL_PRICING: Record<string, ModelPricing> = {
  'qwen/qwen3.8-27b': { inputMicroUsdPer1M: 300_000, outputMicroUsdPer1M: 600_000 },
  'openai/gpt-oss-20b': { inputMicroUsdPer1M: 200_000, outputMicroUsdPer1M: 400_000 },
  'openai/gpt-oss-120b': { inputMicroUsdPer1M: 600_000, outputMicroUsdPer1M: 1_200_000 },
  'gemini-3.8-flash': { inputMicroUsdPer1M: 150_000, outputMicroUsdPer1M: 600_000 },
  'gemini-3.1-flash-lite': { inputMicroUsdPer1M: 100_000, outputMicroUsdPer1M: 400_000 },
  'llama-3.3-70b-versatile': { inputMicroUsdPer1M: 590_000, outputMicroUsdPer1M: 790_000 },
  'gemini-2.5-flash': { inputMicroUsdPer1M: 150_000, outputMicroUsdPer1M: 600_000 },
};

export const PRIMARY_MODEL = 'qwen/qwen3.8-27b';
export const FALLBACK_MODEL = 'gemini-3.1-flash-lite';

const DEFAULT_PRICING = MODEL_PRICING[PRIMARY_MODEL]!;
const FALLBACK_PRICING = MODEL_PRICING[FALLBACK_MODEL]!;
const WORST_CASE: Record<string, ModelPricing> = Object.create(null);
let maxIn = FALLBACK_PRICING.inputMicroUsdPer1M;
let maxOut = FALLBACK_PRICING.outputMicroUsdPer1M;
for (const m in MODEL_PRICING) {
  const p = MODEL_PRICING[m]!;
  if (p.inputMicroUsdPer1M > maxIn) maxIn = p.inputMicroUsdPer1M;
  if (p.outputMicroUsdPer1M > maxOut) maxOut = p.outputMicroUsdPer1M;
  WORST_CASE[m] = { inputMicroUsdPer1M: Math.max(p.inputMicroUsdPer1M, FALLBACK_PRICING.inputMicroUsdPer1M), outputMicroUsdPer1M: Math.max(p.outputMicroUsdPer1M, FALLBACK_PRICING.outputMicroUsdPer1M) };
}
const MAX_PRICING: ModelPricing = { inputMicroUsdPer1M: maxIn, outputMicroUsdPer1M: maxOut };

export function estimateInputTokens(messages: unknown): number {
  if (Array.isArray(messages)) {
    let bytes = 0;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i] as { role?: unknown; content?: unknown } | null;
      bytes += m && typeof m.content === 'string'
        ? Buffer.byteLength(m.content, 'utf8') + (typeof m.role === 'string' ? m.role.length : 0) + 4
        : Buffer.byteLength(JSON.stringify(m) ?? '', 'utf8');
    }
    return bytes + 20;
  }
  return Buffer.byteLength(typeof messages === 'string' ? messages : JSON.stringify(messages) ?? '', 'utf8') + 20;
}

export function estimateWorstCaseReservationMicroUsd(messages: unknown, maxTokens = 512, requestedModel = PRIMARY_MODEL): number {
  const r = WORST_CASE[requestedModel] ?? MAX_PRICING;
  const estIn = estimateInputTokens(messages);
  const capOut = maxTokens < 1 ? 1 : maxTokens > 4096 ? 4096 : maxTokens;
  const inCost = estIn > 0 ? Math.ceil((estIn * r.inputMicroUsdPer1M) / 1_000_000) : 0;
  const outCost = Math.ceil((capOut * r.outputMicroUsdPer1M) / 1_000_000);
  const total = inCost + outCost;
  return total > 1 ? total : 1;
}

export function calculateActualCostMicroUsd(model: string, promptTokens: number, completionTokens: number): number {
  const p = MODEL_PRICING[model] ?? DEFAULT_PRICING;
  const pt = promptTokens > 0 ? promptTokens : 0;
  const ct = completionTokens > 0 ? completionTokens : 0;
  return Math.ceil((pt * p.inputMicroUsdPer1M) / 1_000_000) + Math.ceil((ct * p.outputMicroUsdPer1M) / 1_000_000);
}
