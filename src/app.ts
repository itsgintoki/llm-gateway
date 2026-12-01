import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import crypto from 'node:crypto';
import { z, ZodError } from 'zod';
import { env, pool } from './db/index.js';
import { authenticateAndReserve, settleReservation, releaseReservation, getKeyUsage, GatewayError, UnauthorizedError, type ReservationResult } from './services/budget.service.js';
import { estimateWorstCaseReservationMicroUsd, PRIMARY_MODEL } from './config/pricing.js';
import { executeChatCompletion, UpstreamProviderError, getCircuitBreakerStatus, type ChatMessage } from './services/llm.service.js';

export const app = express();
app.disable('x-powered-by');
app.set('etag', false);

const ID_PREFIX = `req_${crypto.randomBytes(6).toString('hex')}_`;
let idSeq = 0;

const allowedOrigins = new Set(env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean));
const corsMw = cors({ origin: allowedOrigins.size > 0 ? (origin, cb) => cb(null, !origin || allowedOrigins.has(origin)) : false });
app.use(helmet());
app.use((req, res, next) => (req.headers.origin ? corsMw(req, res, next) : next()));
app.use(express.json({ limit: '2mb' }));

const chatRequestSchema = z.object({
  model: z.string().default(PRIMARY_MODEL),
  messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().min(1, 'Message content must not be empty') })).min(1, 'At least one message is required'),
  max_tokens: z.number().int().min(1).max(4096).optional().default(512),
  temperature: z.number().min(0).max(2).optional().default(0.7),
  stream: z.boolean().optional().default(false).refine((v) => v === false, { message: 'Streaming (stream: true) is explicitly not supported to guarantee deterministic, zero-trust financial accounting.' }),
});

function fastParseChatBody(body: unknown): { model: string; messages: ChatMessage[]; max_tokens: number; temperature: number } | null {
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
  return { model, messages: b.messages as ChatMessage[], max_tokens, temperature };
}

const ROOT_INFO = {
  service: 'Minimal Production LLM Gateway',
  version: '1.0.0',
  status: 'operational',
  endpoints: { health: 'GET /health', chat_completions: 'POST /v1/chat/completions (Auth: Bearer rok_...)', usage_telemetry: 'GET /v1/usage?key=rok_... or Bearer header' },
  architecture: { concurrency: 'Two-Phase Pessimistic Reservation (SELECT ... FOR UPDATE)', financial_accounting: 'Integer micro-USD (1 USD = 1,000,000 µUSD)', primary_provider: 'Groq (qwen/qwen3.8-27b)', fallback_provider: 'Google AI Studio (gemini-3.1-flash-lite)' },
};

app.get('/health', async (_req: Request, res: Response) => {
  try {
    await pool.query('SELECT 1');
    return res.status(200).json({ status: 'ok', circuit_breaker: getCircuitBreakerStatus().state, timestamp: new Date().toISOString() });
  } catch (err) {
    return res.status(503).json({ status: 'unhealthy', database: 'unreachable', error: (err as Error).message });
  }
});

app.get('/', (_req: Request, res: Response) => { res.status(200).json(ROOT_INFO); });

app.post('/v1/chat/completions', async (req: Request, res: Response, next: NextFunction) => {
  let reservation: ReservationResult | null = null;
  const requestId = (req.headers['x-request-id'] as string) || `${ID_PREFIX}${++idSeq}`;
  res.setHeader('x-request-id', requestId);
  const clientAbort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) clientAbort.abort(); });

  try {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) throw new UnauthorizedError('Missing or malformed Authorization header. Expected Bearer <key>');
    const rawKey = auth.slice(7).trim();
    if (!rawKey) throw new UnauthorizedError('Bearer token must not be empty');

    let data = fastParseChatBody(req.body);
    if (!data) {
      const parsed = chatRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: { code: 'invalid_request_error', message: 'Request body failed validation', details: parsed.error.issues } });
      data = parsed.data;
    }

    const { messages, max_tokens, temperature, model } = data;
    reservation = await authenticateAndReserve(rawKey, estimateWorstCaseReservationMicroUsd(messages, max_tokens, model));
    const simFail = req.headers['x-simulate-primary-failure'] === 'true' || req.headers['x-simulate-primary-failure'] === '1';
    const exec = await executeChatCompletion({ model, messages, max_tokens, temperature, stream: false }, simFail, clientAbort.signal);

    await settleReservation(reservation.keyId, reservation.reservedMicroUsd, exec.costMicroUsd, {
      requestId, requestedModel: model, actualModel: exec.actualModel, providerUsed: exec.providerUsed,
      fallbackTriggered: exec.fallbackTriggered, fallbackReason: exec.fallbackReason, promptTokens: exec.promptTokens,
      completionTokens: exec.completionTokens, costMicroUsd: exec.costMicroUsd, latencyMs: exec.latencyMs, statusCode: 200,
    }, reservation.reservationId);
    reservation = null;
    res.setHeader('Content-Type', 'application/json');
    return res.status(200).end(JSON.stringify(exec.response));
  } catch (err) {
    if (reservation) {
      try { await releaseReservation(reservation.keyId, reservation.reservedMicroUsd, reservation.reservationId); }
      catch (rbErr) { console.error('CRITICAL: Failed to release reservation on error:', rbErr); }
    }
    return next(err);
  }
});

app.get('/v1/usage', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auth = req.headers.authorization;
    let rawKey = auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!rawKey && typeof req.query.key === 'string') {
      rawKey = req.query.key.trim();
      res.setHeader('x-security-advisory', 'Passing API keys in query parameters is discouraged; prefer Authorization: Bearer <key>');
    }
    if (!rawKey) throw new UnauthorizedError('Missing API key. Provide via Authorization header (Bearer rok_...) or ?key= query parameter.');
    return res.status(200).json(await getKeyUsage(rawKey));
  } catch (err) { return next(err); }
});

app.use((_req: Request, res: Response) => { res.status(404).json({ error: { code: 'not_found', message: 'The requested gateway endpoint does not exist' } }); });

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) return res.status(400).json({ error: { code: 'invalid_request_error', message: 'Schema validation error', details: err.issues } });
  if (err instanceof GatewayError) return res.status(err.statusCode).json(err.payload);
  if (err instanceof UpstreamProviderError) return res.status(err.statusCode).json({ error: { code: 'upstream_provider_error', provider: err.provider, message: err.message } });
  if (err instanceof SyntaxError && 'status' in err && (err as { status: number }).status === 400) {
    return res.status(400).json({ error: { code: 'bad_request', message: 'Invalid JSON payload format in request body' } });
  }
  console.error('Unhandled Gateway Exception:', err);
  return res.status(500).json({ error: { code: 'internal_server_error', message: 'An unexpected internal error occurred in the gateway' } });
});
