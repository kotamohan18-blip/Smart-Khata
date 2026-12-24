const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_NESTING_DEPTH = 10;

/**
 * Recursively inspects parsed JSON / query objects for:
 * - Prototype pollution keys (__proto__, constructor, prototype)
 * - MongoDB $-prefixed operator keys ($gt, $ne, $where, $set, etc.)
 * - Excessively deep nesting (> MAX_NESTING_DEPTH)
 */
const findUnsafePayloadReason = (value, depth = 0) => {
  if (depth > MAX_NESTING_DEPTH) {
    return 'Request payload exceeds maximum allowed nesting depth';
  }

  if (value === null || typeof value !== 'object') {
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const reason = findUnsafePayloadReason(item, depth + 1);
      if (reason) return reason;
    }
    return null;
  }

  for (const key of Object.getOwnPropertyNames(value)) {
    if (DANGEROUS_KEYS.has(key) || key.startsWith('$')) {
      return 'Request payload contains disallowed key names';
    }
    const reason = findUnsafePayloadReason(value[key], depth + 1);
    if (reason) return reason;
  }

  return null;
};

export const rejectUnsafePayloads = (req, res, next) => {
  if (req.body !== undefined) {
    const bodyReason = findUnsafePayloadReason(req.body, 0);
    if (bodyReason) {
      return res.status(400).json({ error: bodyReason });
    }
  }

  if (req.query !== undefined) {
    const queryReason = findUnsafePayloadReason(req.query, 0);
    if (queryReason) {
      return res.status(400).json({ error: queryReason });
    }
  }

  return next();
};
