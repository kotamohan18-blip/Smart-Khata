/**
 * Reminder worker startup policy:
 * - Never runs in `test`.
 * - In `production`, strictly opt-in (`REMINDER_WORKER_ENABLED=true`) so web
 *   replicas cannot accidentally activate duplicate schedulers.
 * - In non-production (local development), enabled unless explicitly set to `'false'`.
 */
export const shouldStartReminderWorker = (env = process.env) => {
  if (env.NODE_ENV === 'test') {
    return false;
  }
  const raw =
    typeof env.REMINDER_WORKER_ENABLED === 'string'
      ? env.REMINDER_WORKER_ENABLED.trim().toLowerCase()
      : '';
  if (env.NODE_ENV === 'production') {
    return raw === 'true';
  }
  return raw !== 'false';
};

export const createReminderPollRunner = ({
  scheduleFn,
  processFn,
  onError = (err) => console.error('Reminder worker error:', err?.message || 'Unknown error'),
}) => {
  let inFlight = false;
  return async () => {
    if (inFlight) {
      return { skipped: true };
    }
    inFlight = true;
    try {
      await scheduleFn();
      await processFn();
      return { skipped: false };
    } catch (err) {
      onError(err);
      return { skipped: false, failed: true };
    } finally {
      inFlight = false;
    }
  };
};
