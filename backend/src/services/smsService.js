/**
 * Notification service abstraction for SMS OTP delivery.
 *
 * Development default: `SMS_PROVIDER=dev_console`
 * Logs the OTP locally so it can be read during Postman testing.
 * Logging OTPs is strictly blocked when NODE_ENV === 'production'.
 *
 * To integrate a real provider later (e.g. Twilio, MSG91, AWS SNS):
 * 1. Add a provider handler to `providers` below implementing `async send({ phone, message, metadata })`.
 * 2. Store its credentials in `backend/.env` (never hardcode them).
 * 3. Set `SMS_PROVIDER=<provider_name>` in `backend/.env`.
 */

const devConsoleProvider = {
  async send({ phone, message, metadata }) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'Development SMS provider cannot be used in production. Configure a real SMS provider.'
      );
    }

    console.log(
      `[DEV SMS] To: ${phone} | Tx: ${metadata.transactionId} | ${message}`
    );

    return {
      provider: 'dev_console',
      delivered: true,
    };
  },
};

const providers = {
  dev_console: devConsoleProvider,
};

const getSmsProvider = () => {
  const providerName = (process.env.SMS_PROVIDER || 'dev_console').trim();
  const provider = providers[providerName];

  if (!provider) {
    throw new Error(`Unsupported SMS provider configured: '${providerName}'`);
  }

  return provider;
};

export const sendDebtConfirmationOtp = async ({
  phone,
  transactionId,
  shopName,
  amount,
  otp,
  expiresInMinutes,
}) => {
  const provider = getSmsProvider();
  const message = `Smart Khata: Your OTP to confirm credit of Rs.${amount} at ${shopName} (Ref: ${transactionId}) is ${otp}. Valid for ${expiresInMinutes} minutes. Do not share.`;

  // Never return the OTP from this service.
  return provider.send({
    phone,
    message,
    metadata: { transactionId, shopName },
  });
};
