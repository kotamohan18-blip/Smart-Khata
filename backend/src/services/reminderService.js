import crypto from 'node:crypto';
import Customer from '../models/Customer.js';
import Debt from '../models/Debt.js';
import ReminderJob from '../models/ReminderJob.js';
import Shop from '../models/Shop.js';
import { calculateDebtEffectiveBalance, fromPaise } from './balanceService.js';
import {
  ReminderDeliveryError,
  deliverPaymentReminder,
} from './reminderDeliveryService.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  getCalendarDateInTimezone,
  getDueDateCalendarParts,
  isValidIanaTimezone,
  parseStrictDateOnly,
  zonedStartOfDayUtcMs,
} from '../utils/temporalValidation.js';

export const DAYTIME_START_HOUR = 9; // 09:00 local shop time
export const DAYTIME_END_HOUR = 21; // 21:00 exclusive (09:00 - 20:59)
export const DEFAULT_STALE_LOCK_MS = 5 * 60 * 1000;
export const DEFAULT_RETRY_BASE_MS = 5 * 60 * 1000;

const resolveShopTimezone = (shop) => {
  const tz = shop?.timezone;
  return tz && isValidIanaTimezone(tz) ? tz : DEFAULT_SHOP_TIMEZONE;
};

const getLocalHourInTimezone = (instant, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    hour: '2-digit',
  }).formatToParts(instant);
  return Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
};

export const isWithinDaytimeWindow = (instant, timeZone) => {
  const hour = getLocalHourInTimezone(instant, timeZone);
  return hour >= DAYTIME_START_HOUR && hour < DAYTIME_END_HOUR;
};

export const getNextDaytimeWindowStart = (instant, timeZone) => {
  const dateStr = getCalendarDateInTimezone(instant, timeZone);
  const { year, month, day } = parseStrictDateOnly(dateStr);
  const hour = getLocalHourInTimezone(instant, timeZone);
  const targetDay = hour >= DAYTIME_END_HOUR ? day + 1 : day;
  const midnightMs = zonedStartOfDayUtcMs(year, month, targetDay, timeZone);
  // 09:00 local time (using 9 hours from local midnight via zoned calculation)
  return new Date(midnightMs + DAYTIME_START_HOUR * 60 * 60 * 1000);
};

const resolveNotificationChannel = (customer) => {
  if (!customer || !customer.isActive || customer.reminderConsent !== true) {
    return null;
  }
  if (customer.emailVerified === true && customer.email) {
    return { channel: 'email', destination: customer.email };
  }
  if (customer.phoneVerified === true && customer.phone) {
    return { channel: 'sms', destination: customer.phone };
  }
  return null;
};

export const evaluateDebtReminderEligibility = async ({
  shop,
  debt,
  customer,
  asOf = new Date(),
}) => {
  if (!shop || shop.remindersEnabled === false) {
    return { eligible: false, reason: 'reminders_disabled' };
  }
  if (!debt || String(debt.shopId) !== String(shop._id)) {
    return { eligible: false, reason: 'debt_not_in_shop' };
  }
  if (debt.status !== 'confirmed') {
    return { eligible: false, reason: `debt_status_${debt.status}` };
  }
  if (!customer || String(customer.shopId) !== String(shop._id)) {
    return { eligible: false, reason: 'customer_not_found' };
  }
  if (!customer.isActive) {
    return { eligible: false, reason: 'customer_inactive' };
  }
  if (customer.reminderConsent !== true) {
    return { eligible: false, reason: 'no_reminder_consent' };
  }

  const target = resolveNotificationChannel(customer);
  if (!target) {
    return { eligible: false, reason: 'no_verified_channel' };
  }

  const balance = await calculateDebtEffectiveBalance({
    shopId: shop._id,
    debt,
    asOf,
  });

  if (balance.internal.outstandingPaise <= 0) {
    return { eligible: false, reason: 'zero_outstanding_balance' };
  }

  return {
    eligible: true,
    channel: target.channel,
    destination: target.destination,
    balance,
  };
};

export const computeReminderSchedule = ({
  shop,
  debt,
  lastSentAt = null,
  asOf = new Date(),
}) => {
  const shopTimezone = resolveShopTimezone(shop);
  const intervalDays =
    typeof shop?.reminderIntervalDays === 'number' &&
    Number.isInteger(shop.reminderIntervalDays) &&
    shop.reminderIntervalDays >= 1
      ? shop.reminderIntervalDays
      : 3;

  const anchorInstant = lastSentAt || debt.confirmedAt || debt.createdAt || asOf;
  const anchorDateStr = getCalendarDateInTimezone(anchorInstant, shopTimezone);
  const anchorParts = parseStrictDateOnly(anchorDateStr);

  const nextStartMs = zonedStartOfDayUtcMs(
    anchorParts.year,
    anchorParts.month,
    anchorParts.day + intervalDays,
    shopTimezone
  );
  const nextReminderDate = getCalendarDateInTimezone(
    new Date(nextStartMs),
    shopTimezone
  );
  const todayInShopTz = getCalendarDateInTimezone(asOf, shopTimezone);

  return {
    shopTimezone,
    intervalDays,
    anchorDate: anchorDateStr,
    nextReminderDate,
    nextScheduledFor: new Date(nextStartMs),
    isDue: todayInShopTz >= nextReminderDate,
    periodKey: todayInShopTz,
  };
};

export const scheduleDueReminders = async ({
  shopId = null,
  asOf = new Date(),
} = {}) => {
  const shopFilter = shopId ? { _id: shopId } : {};
  const shops = await Shop.find(shopFilter).lean();

  let scheduledCount = 0;
  let skippedIneligibleCount = 0;
  const jobs = [];

  for (const shop of shops) {
    if (shop.remindersEnabled === false) continue;

    const debts = await Debt.find({
      shopId: shop._id,
      status: 'confirmed',
    }).lean();

    if (debts.length === 0) continue;

    const customerIds = [...new Set(debts.map((d) => String(d.customerId)))];
    const customers = await Customer.find({
      _id: { $in: customerIds },
      shopId: shop._id,
    }).lean();
    const customerMap = new Map(customers.map((c) => [String(c._id), c]));

    for (const debt of debts) {
      const customer = customerMap.get(String(debt.customerId));
      const eligibility = await evaluateDebtReminderEligibility({
        shop,
        debt,
        customer,
        asOf,
      });

      if (!eligibility.eligible) {
        skippedIneligibleCount += 1;
        continue;
      }

      const lastSentJob = await ReminderJob.findOne({
        shopId: shop._id,
        debtId: debt._id,
        status: 'sent',
      })
        .sort({ sentAt: -1 })
        .select('sentAt')
        .lean();

      const schedule = computeReminderSchedule({
        shop,
        debt,
        lastSentAt: lastSentJob?.sentAt || null,
        asOf,
      });

      if (!schedule.isDue) {
        continue;
      }

      const idempotencyKey = `rem:${shop._id}:${debt._id}:${schedule.periodKey}`;
      try {
        const job = await ReminderJob.findOneAndUpdate(
          {
            shopId: shop._id,
            debtId: debt._id,
            periodKey: schedule.periodKey,
          },
          {
            $setOnInsert: {
              idempotencyKey,
              shopId: shop._id,
              debtId: debt._id,
              customerId: debt.customerId,
              transactionId: debt.transactionId,
              periodKey: schedule.periodKey,
              channel: eligibility.channel,
              status: 'pending',
              scheduledFor: asOf,
              nextAttemptAt: asOf,
            },
          },
          { upsert: true, returnDocument: 'after' }
        );
        scheduledCount += 1;
        jobs.push(job);
      } catch (err) {
        if (err.code !== 11000) {
          throw err;
        }
      }
    }
  }

  return {
    scheduledCount,
    skippedIneligibleCount,
    jobs,
  };
};

export const claimNextReminderJob = async ({
  workerId = `worker-${crypto.randomBytes(4).toString('hex')}`,
  shopId = null,
  now = new Date(),
  staleLockMs = DEFAULT_STALE_LOCK_MS,
} = {}) => {
  const staleCutoff = new Date(now.getTime() - staleLockMs);
  const filter = {
    ...(shopId ? { shopId } : {}),
    $or: [
      { status: 'pending', nextAttemptAt: { $lte: now } },
      {
        status: 'failed',
        isPermanentFailure: false,
        $expr: { $lt: ['$attempts', '$maxAttempts'] },
        nextAttemptAt: { $lte: now },
      },
      {
        status: 'processing',
        lockedAt: { $lte: staleCutoff },
      },
    ],
  };

  return ReminderJob.findOneAndUpdate(
    filter,
    {
      $set: {
        status: 'processing',
        lockedAt: now,
        workerId,
      },
      $inc: { attempts: 1 },
    },
    {
      sort: { nextAttemptAt: 1, createdAt: 1 },
      returnDocument: 'after',
    }
  );
};

export const processClaimedReminderJob = async ({
  job,
  now = new Date(),
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  enforceDaytimeWindow = true,
}) => {
  const [shop, debt, customer] = await Promise.all([
    Shop.findById(job.shopId).lean(),
    Debt.findOne({ _id: job.debtId, shopId: job.shopId }).lean(),
    Customer.findOne({ _id: job.customerId, shopId: job.shopId }).lean(),
  ]);

  const eligibility = await evaluateDebtReminderEligibility({
    shop,
    debt,
    customer,
    asOf: now,
  });

  if (!eligibility.eligible) {
    return ReminderJob.findByIdAndUpdate(
      job._id,
      {
        $set: {
          status: 'skipped',
          skippedAt: now,
          skipReason: eligibility.reason,
          lockedAt: null,
          workerId: null,
        },
      },
      { returnDocument: 'after' }
    );
  }

  const shopTimezone = resolveShopTimezone(shop);
  if (enforceDaytimeWindow && !isWithinDaytimeWindow(now, shopTimezone)) {
    const nextWindow = getNextDaytimeWindowStart(now, shopTimezone);
    return ReminderJob.findByIdAndUpdate(
      job._id,
      {
        $set: {
          status: 'pending',
          nextAttemptAt: nextWindow,
          lockedAt: null,
          workerId: null,
        },
        $inc: { attempts: -1 },
      },
      { returnDocument: 'after' }
    );
  }

  let dueDateStr = null;
  if (debt.dueDate) {
    const parts = getDueDateCalendarParts(debt.dueDate, shopTimezone);
    dueDateStr = `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
  }

  try {
    const delivery = await deliverPaymentReminder({
      channel: eligibility.channel,
      destination: eligibility.destination,
      shopName: shop.shopName,
      transactionId: debt.transactionId,
      outstandingAmount: eligibility.balance.public.outstandingBalance,
      dueDateStr,
    });

    if (!delivery || delivery.delivered !== true) {
      throw new ReminderDeliveryError('Provider did not confirm delivery', {
        code: 'PROVIDER_UNCONFIRMED',
        isPermanent: false,
      });
    }

    return ReminderJob.findByIdAndUpdate(
      job._id,
      {
        $set: {
          status: 'sent',
          sentAt: new Date(),
          channel: eligibility.channel,
          providerName: delivery.providerName || 'unknown',
          isSimulated: Boolean(delivery.isSimulated),
          outstandingAmountAtSend: eligibility.balance.public.outstandingBalance,
          lastError: null,
          isPermanentFailure: false,
          lockedAt: null,
          workerId: null,
        },
      },
      { returnDocument: 'after' }
    );
  } catch (err) {
    const isPermanent = Boolean(err?.isPermanent);
    const exhausted = job.attempts >= job.maxAttempts;
    const backoffMs = retryBaseMs * 2 ** Math.max(0, job.attempts - 1);
    const safeError = String(err?.message || 'Delivery failed').slice(0, 300);

    return ReminderJob.findByIdAndUpdate(
      job._id,
      {
        $set: {
          status: 'failed',
          isPermanentFailure: isPermanent || exhausted,
          lastError: safeError,
          nextAttemptAt:
            isPermanent || exhausted
              ? null
              : new Date(now.getTime() + backoffMs),
          lockedAt: null,
          workerId: null,
        },
      },
      { returnDocument: 'after' }
    );
  }
};

export const runReminderWorkerBatch = async ({
  shopId = null,
  workerId = `worker-${crypto.randomBytes(4).toString('hex')}`,
  now = new Date(),
  maxJobs = 50,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  enforceDaytimeWindow = true,
} = {}) => {
  const processed = [];
  for (let i = 0; i < maxJobs; i += 1) {
    const job = await claimNextReminderJob({
      workerId,
      shopId,
      now,
      staleLockMs,
    });
    if (!job) break;
    const updated = await processClaimedReminderJob({
      job,
      now,
      retryBaseMs,
      enforceDaytimeWindow,
    });
    processed.push(updated);
  }
  return processed;
};
