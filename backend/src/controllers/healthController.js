import mongoose from 'mongoose';
import {
  shouldFailClosedWithoutTransactions,
  supportsTransactions,
} from '../config/db.js';

export const getHealthStatus = (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;

  res.status(200).json({
    status: 'ok',
    service: 'Smart Khata API',
    database: dbConnected ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString(),
  });
};

export const getReadinessStatus = async (req, res) => {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return res.status(503).json({
      status: 'not_ready',
      service: 'Smart Khata API',
      database: 'disconnected',
      timestamp: new Date().toISOString(),
    });
  }

  try {
    await mongoose.connection.db.admin().ping();
  } catch {
    return res.status(503).json({
      status: 'not_ready',
      service: 'Smart Khata API',
      database: 'unavailable',
      timestamp: new Date().toISOString(),
    });
  }

  const requireTransactions = shouldFailClosedWithoutTransactions();
  const txSupported = await supportsTransactions();

  if (requireTransactions && !txSupported) {
    return res.status(503).json({
      status: 'not_ready',
      service: 'Smart Khata API',
      database: 'connected',
      transactions: 'unavailable',
      timestamp: new Date().toISOString(),
    });
  }

  return res.status(200).json({
    status: 'ready',
    service: 'Smart Khata API',
    database: 'connected',
    transactions: txSupported ? 'supported' : 'unavailable',
    timestamp: new Date().toISOString(),
  });
};
