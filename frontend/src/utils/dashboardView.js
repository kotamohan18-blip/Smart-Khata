import {
  DEFAULT_SHOP_TIMEZONE,
  formatCurrency,
  formatDate,
  getDebtStatusMeta,
  getPaymentMethodLabel,
} from './formatters.js';

const resolveSafeTimeZone = (timeZone) => {
  const candidate =
    typeof timeZone === 'string' && timeZone.trim()
      ? timeZone.trim()
      : DEFAULT_SHOP_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_SHOP_TIMEZONE;
  }
};

export const getUserInitials = (name, email) => {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (cleanName) {
    const parts = cleanName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
    }
    return cleanName.slice(0, 2).toUpperCase();
  }
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  if (cleanEmail) {
    return cleanEmail.slice(0, 2).toUpperCase();
  }
  return 'SK';
};

export const formatMonthLabel = (asOf, timeZone = DEFAULT_SHOP_TIMEZONE) => {
  const date = asOf ? new Date(asOf) : new Date();
  if (Number.isNaN(date.getTime())) return 'this month';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: resolveSafeTimeZone(timeZone),
    month: 'short',
    year: 'numeric',
  }).format(date);
};

export const pluralize = (count, singular, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;

/**
 * Maps a single backend `recentActivity` entry (debt or payment) to safe,
 * accurate presentation metadata. Never renders fully reversed payments as Paid.
 */
export const getActivityPresentation = (
  item,
  shopTimezone = DEFAULT_SHOP_TIMEZONE
) => {
  if (!item || typeof item !== 'object') {
    return null;
  }

  if (item.type === 'payment') {
    const totalReversed =
      typeof item.totalReversed === 'number' ? item.totalReversed : 0;
    const effectiveAmount =
      typeof item.effectiveAmount === 'number'
        ? item.effectiveAmount
        : typeof item.amount === 'number'
          ? item.amount
          : 0;
    const originalAmount =
      typeof item.originalAmount === 'number'
        ? item.originalAmount
        : effectiveAmount + totalReversed;
    const isFullyReversed =
      item.isFullyReversed === true ||
      item.status === 'reversed' ||
      (totalReversed > 0 && effectiveAmount <= 0);
    const isPartiallyReversed = !isFullyReversed && totalReversed > 0;
    const methodLabel = getPaymentMethodLabel(item.paymentMethod);
    const refId = item.paymentId || 'Payment';
    const linkTo = item.id ? `/payments/${item.id}` : '/payments';

    if (isFullyReversed) {
      return {
        key: `payment-${item.id || refId}`,
        type: 'payment',
        customerName: item.customerName || 'Unknown customer',
        particulars: `Payment ${refId} (${methodLabel}) · Fully reversed`,
        amountText: formatCurrency(originalAmount),
        amountSubtext: `Reversed ${formatCurrency(totalReversed)}`,
        amountTone: 'reversed',
        statusLabel: 'Reversed',
        statusClass: 'pill-red',
        actionLabel: 'View details',
        linkTo,
        timestamp: item.timestamp || item.paidAt || item.createdAt,
      };
    }

    if (isPartiallyReversed) {
      return {
        key: `payment-${item.id || refId}`,
        type: 'payment',
        customerName: item.customerName || 'Unknown customer',
        particulars: `Payment ${refId} (${methodLabel}) · Partial reversal`,
        amountText: `+${formatCurrency(effectiveAmount)}`,
        amountSubtext: `Reversed ${formatCurrency(totalReversed)} of ${formatCurrency(originalAmount)}`,
        amountTone: 'warning',
        statusLabel: 'Partial reversal',
        statusClass: 'pill-amber',
        actionLabel: 'View details',
        linkTo,
        timestamp: item.timestamp || item.paidAt || item.createdAt,
      };
    }

    return {
      key: `payment-${item.id || refId}`,
      type: 'payment',
      customerName: item.customerName || 'Unknown customer',
      particulars: `Receipt ${refId} (${methodLabel})`,
      amountText: `+${formatCurrency(effectiveAmount)}`,
      amountSubtext: item.debtTransactionId
        ? `For ${item.debtTransactionId}`
        : null,
      amountTone: 'success',
      statusLabel: 'Paid',
      statusClass: 'pill-green',
      actionLabel: 'View details',
      linkTo,
      timestamp: item.timestamp || item.paidAt || item.createdAt,
    };
  }

  // Debt activity entry
  const linkTo = item.id ? `/debts/${item.id}` : '/debts';
  const statusMeta = getDebtStatusMeta(item.status);
  const originalAmount =
    typeof item.originalAmount === 'number'
      ? item.originalAmount
      : typeof item.amount === 'number'
        ? item.amount
        : null;
  const outstandingBalance =
    typeof item.outstandingBalance === 'number'
      ? item.outstandingBalance
      : originalAmount;
  const description =
    typeof item.description === 'string' && item.description.trim()
      ? item.description.trim()
      : item.transactionId || 'Credit entry';

  if (item.status === 'confirmed' && item.isOverdue) {
    const overdueDays =
      typeof item.daysOverdue === 'number' && item.daysOverdue > 0
        ? item.daysOverdue
        : null;
    return {
      key: `debt-${item.id || item.transactionId}`,
      type: 'debt',
      customerName: item.customerName || 'Unknown customer',
      particulars: description,
      amountText: formatCurrency(outstandingBalance),
      amountSubtext: overdueDays
        ? `${pluralize(overdueDays, 'day')} overdue · Due ${formatDate(item.dueDate, shopTimezone)}`
        : `Due ${formatDate(item.dueDate, shopTimezone)}`,
      amountTone: 'danger',
      statusLabel: 'Overdue',
      statusClass: 'pill-red',
      actionLabel: 'Record payment',
      linkTo,
      timestamp: item.timestamp || item.createdAt,
    };
  }

  const displayAmount =
    item.status === 'confirmed' ? outstandingBalance : originalAmount;
  const amountSubtext =
    item.status === 'confirmed' &&
    typeof item.totalPaid === 'number' &&
    item.totalPaid > 0
      ? `of ${formatCurrency(originalAmount)} · Due ${formatDate(item.dueDate, shopTimezone)}`
      : item.dueDate
        ? `Due ${formatDate(item.dueDate, shopTimezone)}`
        : null;

  let statusLabel = statusMeta.label;
  let actionLabel = 'View details';
  let amountTone = 'default';

  if (item.status === 'pending_confirmation') {
    statusLabel = 'Pending OTP';
  } else if (item.status === 'disputed') {
    actionLabel = 'Resolve dispute';
    amountTone = 'danger';
  } else if (item.status === 'confirmed') {
    actionLabel = 'Record payment';
  }

  return {
    key: `debt-${item.id || item.transactionId}`,
    type: 'debt',
    customerName: item.customerName || 'Unknown customer',
    particulars: description,
    amountText: formatCurrency(displayAmount),
    amountSubtext,
    amountTone,
    statusLabel,
    statusClass: statusMeta.className,
    actionLabel,
    linkTo,
    timestamp: item.timestamp || item.createdAt,
  };
};

/**
 * Produces an honest summary of a `POST /api/reminders/run` response,
 * distinguishing simulated deliveries from real deliveries and daytime deferrals.
 */
export const summarizeReminderRunResult = (result) => {
  const scheduledCount = Number(result?.scheduledCount || 0);
  const skippedIneligibleCount = Number(result?.skippedIneligibleCount || 0);
  const processed = Array.isArray(result?.processed) ? result.processed : [];

  let sentCount = 0;
  let simulatedSentCount = 0;
  let deferredCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const job of processed) {
    if (job?.status === 'sent') {
      sentCount += 1;
      if (job.isSimulated === true) {
        simulatedSentCount += 1;
      }
    } else if (job?.status === 'pending') {
      deferredCount += 1;
    } else if (job?.status === 'skipped') {
      skippedCount += 1;
    } else if (job?.status === 'failed') {
      failedCount += 1;
    }
  }

  const parts = [`Scheduled: ${scheduledCount}`];
  if (sentCount > 0) {
    parts.push(
      simulatedSentCount > 0
        ? `Sent: ${sentCount} (${simulatedSentCount} simulated — no live SMS/email sent for simulated jobs)`
        : `Sent: ${sentCount}`
    );
  }
  if (deferredCount > 0) {
    parts.push(`Deferred to next daytime window: ${deferredCount}`);
  }
  if (skippedCount > 0 || skippedIneligibleCount > 0) {
    parts.push(`Skipped ineligible: ${skippedIneligibleCount + skippedCount}`);
  }
  if (failedCount > 0) {
    parts.push(`Failed: ${failedCount}`);
  }

  if (
    scheduledCount === 0 &&
    processed.length === 0 &&
    skippedIneligibleCount === 0
  ) {
    return {
      tone: 'neutral',
      message: 'No due reminders were eligible to schedule right now.',
      hasSimulated: false,
      failedCount: 0,
    };
  }

  return {
    tone: failedCount > 0 ? 'warning' : 'success',
    message: `Reminder run complete. ${parts.join(' · ')}.`,
    hasSimulated: simulatedSentCount > 0,
    failedCount,
  };
};

/**
 * Builds the recovery OTP request feedback message without leaking
 * terminal hints outside local development `dev_console` delivery.
 */
export const formatRecoveryOtpMessage = (data, { isDev = false } = {}) => {
  const baseMessage =
    typeof data?.message === 'string' && data.message.trim()
      ? data.message.trim()
      : 'Verification OTP sent to your recovery email address.';
  if (isDev === true && data?.deliveryProvider === 'dev_console') {
    return `${baseMessage} (Check the backend terminal for the local development OTP log.)`;
  }
  return baseMessage;
};

/**
 * Resolves the authoritative remindersEnabled flag from the latest dashboard
 * payload when available, falling back to AuthContext shop state before load.
 */
export const resolveDashboardRemindersEnabled = ({ dashboard, shop }) => {
  if (typeof dashboard?.remindersEnabled === 'boolean') {
    return dashboard.remindersEnabled;
  }
  return shop?.remindersEnabled !== false;
};
