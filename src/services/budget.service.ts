import { db, pool } from '../db/index.js';
import { virtualKeys, usageLogs, type NewUsageLog } from '../db/schema.js';
import { hashKey } from '../utils/crypto.js';
import { eq, sql } from 'drizzle-orm';

export class GatewayError extends Error {
  constructor(public readonly statusCode: number, public readonly payload: Record<string, unknown>) {
    super((payload.error as { message?: string })?.message || 'Gateway Error');
    this.name = 'GatewayError';
  }
}

export class UnauthorizedError extends GatewayError {
  constructor(message = 'Invalid or inactive API key') {
    super(401, { error: { code: 'unauthorized', message } });
  }
}

export class BudgetExceededError extends GatewayError {
  constructor(d: { budgetLimitMicroUsd: number; spentMicroUsd: number; reservedMicroUsd: number; requiredReservationMicroUsd: number }) {
    super(402, {
      error: {
        code: 'budget_exceeded',
        message: 'Key budget exhausted or insufficient available balance for worst-case request cost.',
        budget_limit_micro_usd: d.budgetLimitMicroUsd,
        spent_micro_usd: d.spentMicroUsd,
        reserved_micro_usd: d.reservedMicroUsd,
        required_reservation_micro_usd: d.requiredReservationMicroUsd,
      },
    });
  }
}

export interface ReservationResult { reservationId: string; keyId: string; keyName: string; keyPrefix: string; reservedMicroUsd: number }

const RESERVE_SQL = `WITH locked AS (SELECT id, name, key_prefix, budget_limit_micro_usd, spent_micro_usd, reserved_micro_usd, is_active FROM virtual_keys WHERE key_hash = $1 FOR UPDATE), upd AS (UPDATE virtual_keys vk SET reserved_micro_usd = vk.reserved_micro_usd + $2 FROM locked l WHERE vk.id = l.id AND l.is_active = true AND vk.spent_micro_usd + vk.reserved_micro_usd + $2 <= vk.budget_limit_micro_usd RETURNING vk.id), ins AS (INSERT INTO in_flight_reservations (key_id, amount_micro_usd, expires_at) SELECT id, $2, $3 FROM upd RETURNING id) SELECT l.*, (SELECT id FROM ins) AS reservation_id FROM locked l`;

const SETTLE_SQL = `WITH del AS (DELETE FROM in_flight_reservations WHERE id = $1::uuid AND key_id = $2 RETURNING amount_micro_usd), upd AS (UPDATE virtual_keys SET reserved_micro_usd = GREATEST(0, reserved_micro_usd - COALESCE((SELECT amount_micro_usd FROM del), CASE WHEN $1::uuid IS NULL THEN $3::bigint ELSE 0 END)), spent_micro_usd = spent_micro_usd + $4 WHERE id = $2) INSERT INTO usage_logs (key_id, request_id, requested_model, actual_model, provider_used, fallback_triggered, fallback_reason, prompt_tokens, completion_tokens, cost_micro_usd, latency_ms, status_code) VALUES ($2, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`;

const RELEASE_SQL = `WITH del AS (DELETE FROM in_flight_reservations WHERE id = $1::uuid AND key_id = $2 RETURNING amount_micro_usd) UPDATE virtual_keys SET reserved_micro_usd = GREATEST(0, reserved_micro_usd - COALESCE((SELECT amount_micro_usd FROM del), CASE WHEN $1::uuid IS NULL THEN $3::bigint ELSE 0 END)) WHERE id = $2`;

const RECLAIM_SQL = `WITH reclaimed AS (DELETE FROM in_flight_reservations WHERE expires_at <= $1 RETURNING key_id, amount_micro_usd), agg AS (SELECT key_id, COUNT(*)::int AS cnt, SUM(amount_micro_usd)::bigint AS total FROM reclaimed GROUP BY key_id), upd AS (UPDATE virtual_keys vk SET reserved_micro_usd = GREATEST(0, vk.reserved_micro_usd - agg.total) FROM agg WHERE vk.id = agg.key_id RETURNING agg.cnt, agg.total) SELECT COALESCE(SUM(cnt), 0)::int AS reclaimed_count, COALESCE(SUM(total), 0)::bigint AS restored_micro_usd FROM upd`;

export async function authenticateAndReserve(rawKey: string, estimatedCostMicroUsd: number, ttlSeconds = 60): Promise<ReservationResult> {
  const amount = Math.max(0, Math.trunc(estimatedCostMicroUsd));
  const { rows } = await pool.query(RESERVE_SQL, [hashKey(rawKey), amount, new Date(Date.now() + ttlSeconds * 1000)]);
  const row = rows[0];
  if (!row || !row.is_active) throw new UnauthorizedError();
  if (!row.reservation_id) {
    throw new BudgetExceededError({
      budgetLimitMicroUsd: Number(row.budget_limit_micro_usd),
      spentMicroUsd: Number(row.spent_micro_usd),
      reservedMicroUsd: Number(row.reserved_micro_usd),
      requiredReservationMicroUsd: amount,
    });
  }
  return { reservationId: row.reservation_id, keyId: row.id, keyName: row.name, keyPrefix: row.key_prefix, reservedMicroUsd: amount };
}

export async function settleReservation(
  keyId: string,
  reservedMicroUsd: number,
  actualCostMicroUsd: number,
  logEntry: Omit<NewUsageLog, 'id' | 'keyId' | 'createdAt'>,
  reservationId?: string
): Promise<void> {
  const actual = Math.max(0, Math.trunc(actualCostMicroUsd));
  await pool.query(SETTLE_SQL, [
    reservationId ?? null, keyId, Math.max(0, Math.trunc(reservedMicroUsd)), actual,
    logEntry.requestId ?? null, logEntry.requestedModel, logEntry.actualModel, logEntry.providerUsed,
    logEntry.fallbackTriggered ?? false, logEntry.fallbackReason ?? null, logEntry.promptTokens,
    logEntry.completionTokens, actual, logEntry.latencyMs, logEntry.statusCode,
  ]);
}

export async function releaseReservation(keyId: string, reservedMicroUsd: number, reservationId?: string): Promise<void> {
  await pool.query(RELEASE_SQL, [reservationId ?? null, keyId, Math.max(0, Math.trunc(reservedMicroUsd))]);
}

export async function reclaimStaleReservations(): Promise<{ reclaimedCount: number; restoredMicroUsd: number }> {
  const { rows } = await pool.query(RECLAIM_SQL, [new Date()]);
  return { reclaimedCount: Number(rows[0]?.reclaimed_count ?? 0), restoredMicroUsd: Number(rows[0]?.restored_micro_usd ?? 0) };
}

export async function getKeyUsage(rawKeyOrHash: string, isRaw = true) {
  const keyHash = isRaw ? hashKey(rawKeyOrHash) : rawKeyOrHash;
  const [key] = await db.select().from(virtualKeys).where(eq(virtualKeys.keyHash, keyHash)).limit(1);
  if (!key || !key.isActive) throw new UnauthorizedError();

  const [[agg], logs] = await Promise.all([
    db.select({ total: sql<number>`count(*)::int`, fallbacks: sql<number>`count(*) filter (where ${usageLogs.fallbackTriggered} = true)::int` }).from(usageLogs).where(eq(usageLogs.keyId, key.id)),
    db.select().from(usageLogs).where(eq(usageLogs.keyId, key.id)).orderBy(sql`${usageLogs.createdAt} DESC`).limit(20),
  ]);

  const spent = Number(key.spentMicroUsd);
  const reserved = Number(key.reservedMicroUsd);
  const limit = Number(key.budgetLimitMicroUsd);
  return {
    key_name: key.name,
    key_prefix: key.keyPrefix,
    budget_limit_micro_usd: limit,
    spent_micro_usd: spent,
    reserved_micro_usd: reserved,
    remaining_micro_usd: Math.max(0, limit - spent - reserved),
    spend_usd_formatted: `$${(spent / 1_000_000).toFixed(6)}`,
    total_requests: Number(agg?.total ?? 0),
    fallback_count: Number(agg?.fallbacks ?? 0),
    recent_logs: logs,
  };
}
