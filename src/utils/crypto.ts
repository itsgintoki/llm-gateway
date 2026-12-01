import crypto from 'node:crypto';

const cache = new Map<string, string>();

export function hashKey(rawKey: string): string {
  const n = rawKey.length;
  const k = n > 0 && rawKey.charCodeAt(0) > 32 && rawKey.charCodeAt(0) < 127 && rawKey.charCodeAt(n - 1) > 32 && rawKey.charCodeAt(n - 1) < 127 ? rawKey : rawKey.trim();
  let digest = cache.get(k);
  if (digest !== undefined) return digest;
  digest = crypto.createHash('sha256').update(k).digest('hex');
  if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
  cache.set(k, digest);
  return digest;
}
