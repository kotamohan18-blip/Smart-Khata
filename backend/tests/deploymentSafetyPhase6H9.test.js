import 'dotenv/config';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import {
  createReminderPollRunner,
  shouldStartReminderWorker,
} from '../src/utils/reminderWorkerPolicy.js';

describe('Phase 6H.9: Readiness Endpoint & Reminder Worker Safety', () => {
  let server;
  let baseUrl;

  before(async () => {
    await connectDB();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('returns 200 on both /api/health and /api/ready when MongoDB rs0 is connected', async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.status, 'ok');
    assert.equal(healthBody.database, 'connected');

    const readyRes = await fetch(`${baseUrl}/api/ready`);
    assert.equal(readyRes.status, 200);
    const readyBody = await readyRes.json();
    assert.equal(readyBody.status, 'ready');
    assert.equal(readyBody.database, 'connected');
    assert.equal(readyBody.transactions, 'supported');
  });

  it('returns 503 on /api/ready when DB ping fails without leaking internal details', async () => {
    const origAdmin = mongoose.connection.db.admin.bind(mongoose.connection.db);
    mongoose.connection.db.admin = () => ({
      ping: async () => {
        throw new Error('mongodb://secret-user:secret-pass@internal-host:27017');
      },
      command: async () => {
        throw new Error('unavailable');
      },
    });

    try {
      const readyRes = await fetch(`${baseUrl}/api/ready`);
      assert.equal(readyRes.status, 503);
      const raw = await readyRes.text();
      assert.equal(raw.includes('secret-pass'), false);
      assert.equal(raw.includes('internal-host'), false);
      const body = JSON.parse(raw);
      assert.equal(body.status, 'not_ready');
      assert.equal(body.database, 'unavailable');
      assert.equal(body.stack, undefined);
    } finally {
      mongoose.connection.db.admin = origAdmin;
    }
  });

  it('keeps /api/health at 200 and returns 503 on /api/ready when MongoDB is disconnected', async () => {
    await mongoose.disconnect();
    try {
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = await healthRes.json();
      assert.equal(healthBody.status, 'ok');
      assert.equal(healthBody.database, 'disconnected');

      const readyRes = await fetch(`${baseUrl}/api/ready`);
      assert.equal(readyRes.status, 503);
      const readyBody = await readyRes.json();
      assert.equal(readyBody.status, 'not_ready');
      assert.equal(readyBody.database, 'disconnected');
    } finally {
      await connectDB();
    }
  });

  it('requires explicit opt-in for reminder worker in production and prevents overlapping cycles', async () => {
    // Test env never starts worker
    assert.equal(
      shouldStartReminderWorker({
        NODE_ENV: 'test',
        REMINDER_WORKER_ENABLED: 'true',
      }),
      false
    );

    // Production defaults to disabled (safe for web replicas)
    assert.equal(shouldStartReminderWorker({ NODE_ENV: 'production' }), false);
    assert.equal(
      shouldStartReminderWorker({
        NODE_ENV: 'production',
        REMINDER_WORKER_ENABLED: 'false',
      }),
      false
    );
    assert.equal(
      shouldStartReminderWorker({
        NODE_ENV: 'production',
        REMINDER_WORKER_ENABLED: 'true',
      }),
      true
    );

    // Local development defaults to enabled unless disabled
    assert.equal(shouldStartReminderWorker({ NODE_ENV: 'development' }), true);
    assert.equal(
      shouldStartReminderWorker({
        NODE_ENV: 'development',
        REMINDER_WORKER_ENABLED: 'false',
      }),
      false
    );

    // Overlapping cycle guard
    let scheduleCalls = 0;
    let processCalls = 0;
    let release;
    const runCycle = createReminderPollRunner({
      scheduleFn: () => {
        scheduleCalls += 1;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      processFn: async () => {
        processCalls += 1;
      },
    });

    const first = runCycle();
    const second = await runCycle();
    assert.equal(second.skipped, true);
    assert.equal(scheduleCalls, 1);

    release();
    await first;
    assert.equal(processCalls, 1);

    // Recovers cleanly after an error
    const failingRunner = createReminderPollRunner({
      scheduleFn: async () => {
        throw new Error('Transient DB error');
      },
      processFn: async () => {},
      onError: () => {},
    });
    const failedRun = await failingRunner();
    assert.equal(failedRun.failed, true);
  });
});
