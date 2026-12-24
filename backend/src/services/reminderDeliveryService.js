import { EmailServiceError, sendEmail } from './emailService.js';

/**
 * Payment reminder delivery abstraction.
 * - Reuses existing emailService (`gmail_smtp`, `resend`, or non-prod `dev_console`).
 * - Supports `dev_console` SMS simulation only outside production; never pretends
 *   simulated console output is real delivery.
 * - Distinguishes transient errors (retryable) from permanent errors (non-retryable).
 * - Never logs customer PII (names, phone numbers, emails) or raw debt amounts.
 */

export class ReminderDeliveryError extends Error {
  constructor(message, { code = 'DELIVERY_FAILED', isPermanent = false } = {}) {
    super(message);
    this.name = 'ReminderDeliveryError';
    this.code = code;
    this.isPermanent = isPermanent;
  }
}

let customReminderDelivery = null;

export const setReminderDeliveryForTest = (fn) => {
  customReminderDelivery = fn;
};

export const resetReminderDeliveryForTest = () => {
  customReminderDelivery = null;
};

const buildReminderMessage = ({ shopName, transactionId, outstandingAmount, dueDateStr }) => ({
  subject: `Payment Reminder from ${shopName} (${transactionId})`,
  text:
    `Hello,\n\n` +
    `This is a gentle reminder from ${shopName} regarding your credit entry ${transactionId}. ` +
    `Outstanding balance: Rs.${outstandingAmount.toFixed(2)}` +
    (dueDateStr ? ` (Due date: ${dueDateStr}).` : '.') +
    `\n\nIf you have already paid, please ignore this reminder or contact the shop.\n\n` +
    `Thank you,\n${shopName}`,
});

export const deliverPaymentReminder = async ({
  channel,
  destination,
  shopName,
  transactionId,
  outstandingAmount,
  dueDateStr,
}) => {
  if (customReminderDelivery) {
    return customReminderDelivery({
      channel,
      destination,
      shopName,
      transactionId,
      outstandingAmount,
      dueDateStr,
    });
  }

  const { subject, text } = buildReminderMessage({
    shopName,
    transactionId,
    outstandingAmount,
    dueDateStr,
  });

  if (channel === 'email') {
    if (!destination || typeof destination !== 'string') {
      throw new ReminderDeliveryError('Missing email destination', {
        code: 'INVALID_DESTINATION',
        isPermanent: true,
      });
    }

    try {
      const result = await sendEmail({ to: destination, subject, text });
      return {
        providerName: result.provider || 'email',
        isSimulated: result.provider === 'dev_console',
        delivered: true,
      };
    } catch (err) {
      if (err instanceof EmailServiceError) {
        const isPermanent =
          err.code === 'EMAIL_NOT_CONFIGURED' ||
          err.code === 'EMAIL_AUTH_ERROR' ||
          err.code === 'EMAIL_INVALID_CONFIG';
        throw new ReminderDeliveryError(err.message, {
          code: err.code,
          isPermanent,
        });
      }
      throw new ReminderDeliveryError(
        err.message || 'Email delivery failed',
        { code: 'EMAIL_TRANSIENT_ERROR', isPermanent: false }
      );
    }
  }

  if (channel === 'sms') {
    const providerName = (process.env.SMS_PROVIDER || 'dev_console').trim();
    if (process.env.NODE_ENV === 'production' || providerName !== 'dev_console') {
      throw new ReminderDeliveryError(
        'No production SMS provider is configured for payment reminders.',
        { code: 'SMS_PROVIDER_NOT_CONFIGURED', isPermanent: true }
      );
    }

    // Development-only simulation; never log customer phone or PII.
    console.log(
      `[DEV REMINDER SMS SIMULATED] Ref: ${transactionId} | Channel: sms`
    );
    return {
      providerName: 'dev_console',
      isSimulated: true,
      delivered: true,
    };
  }

  throw new ReminderDeliveryError(`Unsupported reminder channel: ${channel}`, {
    code: 'UNSUPPORTED_CHANNEL',
    isPermanent: true,
  });
};
