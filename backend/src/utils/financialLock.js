import crypto from 'node:crypto';
import FinancialOperationLock from '../models/FinancialOperationLock.js';

export const DEFAULT_LOCK_LEASE_MS = 15_000;
export const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 5_000;
const RETRY_INTERVAL_MS = 25;

export class FinancialLockError extends Error {
  constructor(message, status = 409, code = 'FINANCIAL_LOCK_UNAVAILABLE') {
    super(message);
    this.name = 'FinancialLockError';
    this.status = status;
    this.code = code;
  }
}

export const buildDebtLockKey = (shopId, debtId) =>
  `debt:${String(shopId)}:${String(debtId)}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Atomically acquire a lease-based lock with a strictly monotonic `fencingToken`
 * for standalone MongoDB deployments.
 *
 * NOTE: Lock documents are expired (not deleted) on release so `fencingToken`
 * never regresses for a given debt key.
 *
 * STANDALONE LIMITATION: While `fencingToken` enables true atomic single-document
 * fencing on `Debt` updates, standalone MongoDB cannot atomically verify lock
 * ownership and insert into `payments` / `paymentreversals` across collections.
 * Production deployments should use replica-set multi-document transactions.
 */
export const acquireDebtLock = async ({
  shopId,
  debtId,
  leaseMs = DEFAULT_LOCK_LEASE_MS,
  waitTimeoutMs = DEFAULT_LOCK_WAIT_TIMEOUT_MS,
  ownerToken = crypto.randomUUID(),
}) => {
  const key = buildDebtLockKey(shopId, debtId);
  const deadline = Date.now() + waitTimeoutMs;

  while (true) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + leaseMs);

    // 1. Atomic takeover of an expired or released lock (monotonically increments fencingToken)
    const takenOver = await FinancialOperationLock.collection.findOneAndUpdate(
      { _id: key, expiresAt: { $lte: now } },
      {
        $inc: { fencingToken: 1 },
        $set: {
          scope: 'debt',
          shopId,
          debtId,
          ownerToken,
          acquiredAt: now,
          expiresAt,
        },
      },
      { returnDocument: 'after' }
    );

    if (takenOver && takenOver.ownerToken === ownerToken) {
      return {
        key,
        ownerToken,
        fencingToken: takenOver.fencingToken,
        expiresAt: takenOver.expiresAt,
      };
    }

    // 2. First-ever lock creation for this key (_id unique index guarantees single winner)
    try {
      await FinancialOperationLock.collection.insertOne({
        _id: key,
        scope: 'debt',
        shopId,
        debtId,
        ownerToken,
        fencingToken: 1,
        acquiredAt: now,
        expiresAt,
      });
      return { key, ownerToken, fencingToken: 1, expiresAt };
    } catch (err) {
      if (err.code !== 11000) {
        throw err;
      }
    }

    if (Date.now() >= deadline) {
      throw new FinancialLockError(
        'Another financial operation is currently in progress for this debt. Please retry.',
        409,
        'FINANCIAL_LOCK_TIMEOUT'
      );
    }

    await sleep(RETRY_INTERVAL_MS);
  }
};

/**
 * Extend the lease ONLY if this exact `(key, ownerToken, fencingToken)` still holds
 * an unexpired lock. Returns true on renewal, false if ownership was lost.
 */
export const renewDebtLock = async ({
  key,
  ownerToken,
  fencingToken,
  leaseMs = DEFAULT_LOCK_LEASE_MS,
}) => {
  if (!key || !ownerToken || !Number.isInteger(fencingToken)) {
    return false;
  }
  const now = new Date();
  const nextExpiresAt = new Date(now.getTime() + leaseMs);
  const updated = await FinancialOperationLock.collection.findOneAndUpdate(
    {
      _id: key,
      ownerToken,
      fencingToken,
      expiresAt: { $gt: now },
    },
    { $set: { expiresAt: nextExpiresAt } },
    { returnDocument: 'after' }
  );
  return Boolean(updated && updated.ownerToken === ownerToken);
};

/**
 * Verify immediately before a write that this exact lock generation is still held
 * and unexpired. Fails closed with `FINANCIAL_LOCK_LOST` (HTTP 409) if lost.
 */
export const assertDebtLockOwned = async ({
  key,
  ownerToken,
  fencingToken,
}) => {
  if (!key || !ownerToken || !Number.isInteger(fencingToken)) {
    throw new FinancialLockError(
      'Financial lock ownership could not be verified. Please retry.',
      409,
      'FINANCIAL_LOCK_LOST'
    );
  }
  const now = new Date();
  const doc = await FinancialOperationLock.collection.findOne(
    {
      _id: key,
      ownerToken,
      fencingToken,
      expiresAt: { $gt: now },
    },
    { projection: { _id: 1, fencingToken: 1 } }
  );
  if (!doc) {
    throw new FinancialLockError(
      'Financial lock ownership was lost before committing. Please retry.',
      409,
      'FINANCIAL_LOCK_LOST'
    );
  }
  return true;
};

/**
 * Release a lock ONLY if `(key, ownerToken, fencingToken)` still matches.
 * Expires the lease instead of deleting the document so `fencingToken` stays
 * strictly monotonically increasing across all future acquisitions.
 */
export const releaseDebtLock = async ({ key, ownerToken, fencingToken }) => {
  if (!key || !ownerToken || !Number.isInteger(fencingToken)) {
    return false;
  }
  const result = await FinancialOperationLock.collection.updateOne(
    {
      _id: key,
      ownerToken,
      fencingToken,
    },
    {
      $set: {
        ownerToken: null,
        expiresAt: new Date(0),
      },
    }
  );
  return result.modifiedCount === 1;
};

/**
 * Execute `fn(lockHandle)` while holding an exclusive lease lock for `(shopId, debtId)`.
 * Starts a periodic heartbeat renewal timer and exposes `lockHandle.assertOwned()`
 * so callers can fail closed immediately before critical writes.
 */
export const withDebtFinancialLock = async (
  {
    shopId,
    debtId,
    leaseMs = DEFAULT_LOCK_LEASE_MS,
    waitTimeoutMs = DEFAULT_LOCK_WAIT_TIMEOUT_MS,
    heartbeatIntervalMs = Math.max(50, Math.floor(leaseMs / 3)),
  },
  fn
) => {
  const lock = await acquireDebtLock({
    shopId,
    debtId,
    leaseMs,
    waitTimeoutMs,
  });

  let lost = false;
  let renewing = false;

  const timer = setInterval(() => {
    if (lost || renewing) return;
    renewing = true;
    renewDebtLock({
      key: lock.key,
      ownerToken: lock.ownerToken,
      fencingToken: lock.fencingToken,
      leaseMs,
    })
      .then((ok) => {
        if (!ok) lost = true;
      })
      .catch(() => {
        lost = true;
      })
      .finally(() => {
        renewing = false;
      });
  }, heartbeatIntervalMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  const handle = {
    key: lock.key,
    ownerToken: lock.ownerToken,
    fencingToken: lock.fencingToken,
    isLost: () => lost,
    assertOwned: async () => {
      if (lost) {
        throw new FinancialLockError(
          'Financial lock ownership was lost before committing. Please retry.',
          409,
          'FINANCIAL_LOCK_LOST'
        );
      }
      await assertDebtLockOwned(lock);
    },
  };

  try {
    return await fn(handle);
  } finally {
    clearInterval(timer);
    await releaseDebtLock(lock).catch(() => {
      // Lease expiry guarantees recovery if transient release fails.
    });
  }
};
