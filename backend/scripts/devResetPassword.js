import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';

export const SALT_ROUNDS = 12;
const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;
const DEFAULT_DEV_MONGO_URI =
  'mongodb://127.0.0.1:27017/smart_khata?replicaSet=rs0';

export const assertNotProduction = (nodeEnv = process.env.NODE_ENV) => {
  if (nodeEnv === 'production') {
    throw new Error(
      'ABORTED: devResetPassword.js cannot run when NODE_ENV is "production".'
    );
  }
};

export const assertTargetUserId = (userId, expectedUserId) => {
  const cleanExpected = String(expectedUserId || '').trim();
  if (!OBJECT_ID_HEX_REGEX.test(cleanExpected)) {
    throw new Error(
      'ABORTED: DEV_RECOVERY_USER_ID must be a valid 24-character hex ObjectId.'
    );
  }
  if (String(userId) !== cleanExpected) {
    throw new Error(
      `ABORTED: Recovery script is locked strictly to configured user ID ${cleanExpected}.`
    );
  }
};

export const validateRecoveryPassword = (password) => {
  if (typeof password !== 'string') {
    throw new Error('Password must be a string.');
  }

  if (password.length < 8) {
    throw new Error('Password must be at least 8 characters long.');
  }

  if (Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('Password cannot exceed 72 bytes for bcrypt.');
  }
};

export const resolveRecoveryTargetFromEnv = (env = process.env) => {
  const userId = String(env.DEV_RECOVERY_USER_ID || '').trim();
  const expectedEmail = String(env.DEV_RECOVERY_EMAIL || '')
    .trim()
    .toLowerCase();
  const expectedShopId = String(env.DEV_RECOVERY_SHOP_ID || '').trim();

  if (!OBJECT_ID_HEX_REGEX.test(userId)) {
    throw new Error(
      'ABORTED: Set DEV_RECOVERY_USER_ID to the exact 24-hex target User ObjectId.'
    );
  }
  if (!expectedEmail || !expectedEmail.includes('@')) {
    throw new Error(
      'ABORTED: Set DEV_RECOVERY_EMAIL to the exact target account email.'
    );
  }
  if (!OBJECT_ID_HEX_REGEX.test(expectedShopId)) {
    throw new Error(
      'ABORTED: Set DEV_RECOVERY_SHOP_ID to the exact 24-hex target Shop ObjectId.'
    );
  }

  return { userId, expectedEmail, expectedShopId };
};

const promptHidden = (promptText) =>
  new Promise((resolve, reject) => {
    const { stdin, stdout } = process;

    if (!stdin.isTTY) {
      reject(
        new Error(
          'Interactive terminal (TTY) is required to enter the password securely.'
        )
      );
      return;
    }

    stdout.write(promptText);
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          // Ctrl+C
          cleanup();
          stdout.write('\n');
          reject(new Error('Cancelled by user.'));
          return;
        }

        if (ch === '\r' || ch === '\n') {
          cleanup();
          stdout.write('\n');
          resolve(value);
          return;
        }

        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }

        // Ignore other control characters (e.g. escape sequences)
        if (ch >= ' ') {
          value += ch;
        }
      }
    };

    stdin.on('data', onData);
  });

export const resetTargetAccountPassword = async ({
  userId,
  expectedUserId = process.env.DEV_RECOVERY_USER_ID,
  expectedEmail = process.env.DEV_RECOVERY_EMAIL,
  expectedShopId = process.env.DEV_RECOVERY_SHOP_ID,
  newPassword,
}) => {
  assertNotProduction();
  assertTargetUserId(userId, expectedUserId);
  validateRecoveryPassword(newPassword);

  const normalizedEmail = String(expectedEmail || '').trim().toLowerCase();
  if (!normalizedEmail || !OBJECT_ID_HEX_REGEX.test(String(expectedShopId || '').trim())) {
    throw new Error(
      'ABORTED: Expected email and valid shop ID must be explicitly configured.'
    );
  }

  const user = await User.findById(userId);
  if (!user) {
    throw new Error('Target user account was not found.');
  }

  if (user.email !== normalizedEmail) {
    throw new Error(
      'ABORTED: Target user email does not match expected original account.'
    );
  }

  const shop = await Shop.findOne({
    _id: String(expectedShopId).trim(),
    ownerId: user._id,
  });
  if (!shop) {
    throw new Error(
      'ABORTED: Expected shop ownership check failed for target account.'
    );
  }

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

  const result = await User.updateOne(
    { _id: user._id, email: normalizedEmail },
    {
      $set: { passwordHash },
      $inc: { tokenVersion: 1 },
    }
  );

  if (result.modifiedCount !== 1) {
    throw new Error('Password recovery update did not modify the target user.');
  }

  const updated = await User.findById(user._id, {
    email: 1,
    tokenVersion: 1,
  });

  return {
    userId: String(updated._id),
    email: updated.email,
    shopId: String(shop._id),
    shopName: shop.shopName,
    tokenVersion: updated.tokenVersion,
  };
};

const runCli = async () => {
  assertNotProduction();
  const target = resolveRecoveryTargetFromEnv();

  const mongoUri = process.env.MONGO_URI || DEFAULT_DEV_MONGO_URI;

  console.log('Smart Khata — One-Time Development Account Recovery');
  console.log(`Target User ID: ${target.userId}`);
  console.log(`Target Email:   ${target.expectedEmail}`);
  console.log(`Target Shop ID: ${target.expectedShopId}`);
  console.log('Input is hidden. Password and hash will never be displayed.\n');

  const newPassword = await promptHidden('Enter new password (8-72 chars): ');
  validateRecoveryPassword(newPassword);

  const confirmPassword = await promptHidden('Confirm new password: ');
  if (newPassword !== confirmPassword) {
    throw new Error('Passwords do not match. No changes were made.');
  }

  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
  try {
    const summary = await resetTargetAccountPassword({
      userId: target.userId,
      expectedUserId: target.userId,
      expectedEmail: target.expectedEmail,
      expectedShopId: target.expectedShopId,
      newPassword,
    });
    console.log('\nPassword updated successfully.');
    console.log(`Account:       ${summary.email}`);
    console.log(`Shop:          ${summary.shopName} (${summary.shopId})`);
    console.log(`tokenVersion:  ${summary.tokenVersion} (previous JWTs revoked)`);
    console.log(
      'No shops, customers, debts, or payments were modified or deleted.'
    );
  } finally {
    await mongoose.disconnect();
  }
};

const isDirectExecution =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runCli().catch((error) => {
    console.error(`\nError: ${error.message}`);
    process.exit(1);
  });
}
