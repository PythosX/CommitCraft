/**
 * D1-backed atomic rate limiting to protect authentication, access-code redemption, and public forms.
 */
import { AppError } from './http.js';

export async function checkRateLimit(db, key, limit, windowSeconds) {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = nowSec - (nowSec % windowSeconds);
  const bucketKey = `${key}:${windowStart}`;

  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, count, window_start)
       VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET count = rate_limits.count + 1
       RETURNING count`
    )
    .bind(bucketKey, windowStart)
    .first();

  const currentCount = row ? Number(row.count) : 1;

  // Opportunistic cleanup of stale rate limit rows (1% chance per call)
  if (Math.random() < 0.01) {
    await db
      .prepare('DELETE FROM rate_limits WHERE window_start < ?1')
      .bind(nowSec - windowSeconds * 4)
      .run();
  }

  if (currentCount > limit) {
    const retryAfter = windowStart + windowSeconds - nowSec;
    throw new AppError(
      429,
      'RATE_LIMITED',
      `Too many requests. Please wait ${Math.max(1, retryAfter)} seconds and try again.`,
      { retryAfter: Math.max(1, retryAfter) }
    );
  }
}
