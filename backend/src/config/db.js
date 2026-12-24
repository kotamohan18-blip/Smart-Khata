import mongoose from 'mongoose';

export const DEFAULT_MONGO_URI =
  'mongodb://127.0.0.1:27017/smart_khata?replicaSet=rs0';

const connectDB = async () => {
  const mongoUri = process.env.MONGO_URI || DEFAULT_MONGO_URI;

  try {
    const conn = await mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS: 10000,
    });
    const setName = conn.connection?.client?.topology?.description?.setName;
    console.log(
      `MongoDB connected: ${conn.connection.host}${setName ? ` (replicaSet=${setName})` : ''}`
    );
  } catch (error) {
    console.warn(`MongoDB connection failed: ${error.message}`);
    console.warn('Server will continue running without a database connection.');
  }
};

/**
 * Detect whether the active MongoDB connection supports multi-document ACID transactions
 * (replica set member or mongos router).
 */
export const supportsTransactions = async () => {
  if (mongoose.connection.readyState !== 1) {
    return false;
  }
  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    return Boolean(hello.setName || hello.msg === 'isdbgrid');
  } catch {
    return false;
  }
};

/**
 * Standalone fallback policy:
 * - Production fails closed unless explicitly overridden (`REQUIRE_DB_TRANSACTIONS=false`).
 * - Any environment with `REQUIRE_DB_TRANSACTIONS=true` fails closed when transactions
 *   are unavailable.
 * - Standalone development/test fallback (lease lock + monotonic fencing tokens) is
 *   defense-in-depth ONLY and does NOT provide linearizable multi-document ACID safety.
 */
export const shouldFailClosedWithoutTransactions = () => {
  const raw = process.env.REQUIRE_DB_TRANSACTIONS;
  if (typeof raw === 'string' && raw.trim() !== '') {
    return raw.trim().toLowerCase() === 'true';
  }
  return process.env.NODE_ENV === 'production';
};

export default connectDB;
