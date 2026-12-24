/**
 * Simple in-memory sliding-window rate limiter factory.
 * Suitable for single-instance Express apps; replace with a shared store
 * (e.g., Redis) when scaling horizontally across multiple server instances.
 */
export const createRateLimiter = ({
  windowMs,
  max,
  keyGenerator,
  message = 'Too many requests. Please try again later.',
}) => {
  const buckets = new Map();

  const cleanup = () => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of buckets.entries()) {
      const recent = timestamps.filter((t) => t > cutoff);
      if (recent.length === 0) {
        buckets.delete(key);
      } else {
        buckets.set(key, recent);
      }
    }
  };

  const cleanupTimer = setInterval(cleanup, Math.max(windowMs, 60_000));
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  return (req, res, next) => {
    const now = Date.now();
    const cutoff = now - windowMs;
    const key = keyGenerator ? keyGenerator(req) : req.ip || 'unknown';

    const existing = buckets.get(key) || [];
    const recent = existing.filter((t) => t > cutoff);

    if (recent.length >= max) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((recent[0] + windowMs - now) / 1000)
      );
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        error: message,
        retryAfterSeconds,
      });
    }

    recent.push(now);
    buckets.set(key, recent);
    return next();
  };
};
