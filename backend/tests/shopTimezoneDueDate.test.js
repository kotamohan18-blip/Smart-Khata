import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt from '../src/models/Debt.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  getCalendarDateInTimezone,
  getDueDateCalendarParts,
  isValidIanaTimezone,
  parseAndValidateDueDate,
  zonedStartOfDayUtcMs,
} from '../src/utils/temporalValidation.js';
import {
  computeRepaymentDeadlineExclusiveMs,
  computeRepaymentDeadlineMs,
} from '../src/services/mlFeatureService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ML_DIR = path.resolve(__dirname, '..', '..', 'ml');

const IST_SHOP_EMAIL = 'tz.ist@smartkhata-tz-test.local';
const LEGACY_SHOP_EMAIL = 'tz.legacy@smartkhata-tz-test.local';
const NY_SHOP_EMAIL = 'tz.ny@smartkhata-tz-test.local';

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [IST_SHOP_EMAIL, LEGACY_SHOP_EMAIL, NY_SHOP_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6E.3: Shop-Timezone & Due-Date Consistency', () => {
  let server;
  let baseUrl;
  let tokenIst;
  let shopIstId;
  let customerIstId;
  let tokenLegacy;
  let shopLegacyId;
  let customerLegacyId;
  let tokenNy;
  let shopNyId;
  let customerNyId;

  const request = async (method, urlPath, { body, token } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token !== undefined) {
      Object.assign(headers, buildCookieAuthHeaders(token));
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data, token: extractAuthSession(res, data).authToken };
  };

  before(async () => {
    assert.ok(process.env.JWT_SECRET, 'JWT_SECRET must be set in backend/.env');
    await connectDB();
    await Promise.all([User.init(), Shop.init(), Customer.init(), Debt.init()]);
    await cleanupTestData();

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const regIst = await request('POST', '/api/auth/register', {
      body: {
        name: 'IST Owner',
        email: IST_SHOP_EMAIL,
        phone: '9876533001',
        password: 'StrongPassword#123',
        shopName: 'IST Kirana',
        shopPhone: '9876533002',
        address: '10 IST Road, Hyderabad',
      },
    });
    assert.equal(regIst.status, 201);
    tokenIst = regIst.token;
    shopIstId = regIst.data.shop.id;

    const custIst = await request('POST', '/api/customers', {
      token: tokenIst,
      body: { name: 'IST Customer', phone: '9876533111' },
    });
    assert.equal(custIst.status, 201);
    customerIstId = custIst.data._id;

    // Legacy shop without persisted timezone field
    const regLegacy = await request('POST', '/api/auth/register', {
      body: {
        name: 'Legacy Owner',
        email: LEGACY_SHOP_EMAIL,
        phone: '9876533201',
        password: 'StrongPassword#123',
        shopName: 'Legacy Kirana',
        shopPhone: '9876533202',
        address: '20 Legacy Road, Bengaluru',
      },
    });
    assert.equal(regLegacy.status, 201);
    tokenLegacy = regLegacy.token;
    shopLegacyId = regLegacy.data.shop.id;
    await Shop.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(shopLegacyId) },
      { $unset: { timezone: '' } }
    );

    const custLegacy = await request('POST', '/api/customers', {
      token: tokenLegacy,
      body: { name: 'Legacy Customer', phone: '9876533222' },
    });
    assert.equal(custLegacy.status, 201);
    customerLegacyId = custLegacy.data._id;

    // Shop in America/New_York (DST-observing)
    const regNy = await request('POST', '/api/auth/register', {
      body: {
        name: 'NY Owner',
        email: NY_SHOP_EMAIL,
        phone: '9876533301',
        password: 'StrongPassword#123',
        shopName: 'NY Store',
        shopPhone: '9876533302',
        address: '30 Broadway Street, NYC',
      },
    });
    assert.equal(regNy.status, 201);
    tokenNy = regNy.token;
    shopNyId = regNy.data.shop.id;
    await Shop.updateOne(
      { _id: shopNyId },
      { $set: { timezone: 'America/New_York' } }
    );

    const custNy = await request('POST', '/api/customers', {
      token: tokenNy,
      body: { name: 'NY Customer', phone: '9876533333' },
    });
    assert.equal(custNy.status, 201);
    customerNyId = custNy.data._id;
  });

  after(async () => {
    await cleanupTestData();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  });

  it('handles shortly before/after midnight in Asia/Kolkata and America/New_York', () => {
    // 2026-06-01T18:29:59Z === 2026-06-01 23:59:59 IST
    const beforeIstMidnight = Date.parse('2026-06-01T18:29:59Z');
    assert.equal(
      getCalendarDateInTimezone(beforeIstMidnight, 'Asia/Kolkata'),
      '2026-06-01'
    );
    assert.equal(
      parseAndValidateDueDate('2026-06-01', {
        timezone: 'Asia/Kolkata',
        nowMs: beforeIstMidnight,
      }).calendarDate,
      '2026-06-01'
    );

    // 2026-06-01T18:30:01Z === 2026-06-02 00:00:01 IST (still 2026-06-01 in UTC!)
    const afterIstMidnight = Date.parse('2026-06-01T18:30:01Z');
    assert.equal(
      getCalendarDateInTimezone(afterIstMidnight, 'Asia/Kolkata'),
      '2026-06-02'
    );
    assert.ok(
      parseAndValidateDueDate('2026-06-01', {
        timezone: 'Asia/Kolkata',
        nowMs: afterIstMidnight,
      }).error
    );
    assert.equal(
      parseAndValidateDueDate('2026-06-02', {
        timezone: 'Asia/Kolkata',
        nowMs: afterIstMidnight,
      }).calendarDate,
      '2026-06-02'
    );

    // 2026-01-15T04:59:59Z === 2026-01-14 23:59:59 EST (already 2026-01-15 in UTC!)
    const beforeNyMidnight = Date.parse('2026-01-15T04:59:59Z');
    assert.equal(
      getCalendarDateInTimezone(beforeNyMidnight, 'America/New_York'),
      '2026-01-14'
    );
    assert.equal(
      parseAndValidateDueDate('2026-01-14', {
        timezone: 'America/New_York',
        nowMs: beforeNyMidnight,
      }).calendarDate,
      '2026-01-14'
    );

    // 2026-01-15T05:00:01Z === 2026-01-15 00:00:01 EST
    const afterNyMidnight = Date.parse('2026-01-15T05:00:01Z');
    assert.equal(
      getCalendarDateInTimezone(afterNyMidnight, 'America/New_York'),
      '2026-01-15'
    );
    assert.ok(
      parseAndValidateDueDate('2026-01-14', {
        timezone: 'America/New_York',
        nowMs: afterNyMidnight,
      }).error
    );
  });

  it('handles DST spring-forward (23h) and fall-back (25h) without fixed 24h math', () => {
    // 2026-03-08 in America/New_York is spring-forward (23 hours)
    const mar8 = zonedStartOfDayUtcMs(2026, 3, 8, 'America/New_York');
    const mar9 = zonedStartOfDayUtcMs(2026, 3, 9, 'America/New_York');
    assert.equal(mar9 - mar8, 23 * 60 * 60 * 1000);
    assert.equal(new Date(mar8).toISOString(), '2026-03-08T05:00:00.000Z');
    assert.equal(new Date(mar9).toISOString(), '2026-03-09T04:00:00.000Z');

    // 2026-11-01 in America/New_York is fall-back (25 hours)
    const nov1 = zonedStartOfDayUtcMs(2026, 11, 1, 'America/New_York');
    const nov2 = zonedStartOfDayUtcMs(2026, 11, 2, 'America/New_York');
    assert.equal(nov2 - nov1, 25 * 60 * 60 * 1000);
    assert.equal(new Date(nov1).toISOString(), '2026-11-01T04:00:00.000Z');
    assert.equal(new Date(nov2).toISOString(), '2026-11-02T05:00:00.000Z');
  });

  it('validates strict YYYY-MM-DD, leap years, invalid dates, malformed strings, and unsupported timezones', () => {
    const fixedNow = Date.parse('2026-01-10T12:00:00Z');

    // Leap year date 2028-02-29 accepted
    const leap = parseAndValidateDueDate('2028-02-29', {
      timezone: 'Asia/Kolkata',
      nowMs: fixedNow,
    });
    assert.equal(leap.calendarDate, '2028-02-29');
    assert.equal(leap.date.toISOString(), '2028-02-29T00:00:00.000Z');

    // Invalid calendar dates, non-leap Feb 29, timestamps, malformed strings rejected
    const badInputs = [
      '2026-02-30',
      '2025-02-29',
      '2026-13-01',
      '2026-04-31',
      '2026-12-31T00:00:00Z',
      '2026-12-31T10:00:00+05:30',
      '31-12-2026',
      '2026-1-5',
      ' 2026-12-31 ',
      '2026-12-31 ',
      '',
      12345,
      null,
      undefined,
    ];
    for (const input of badInputs) {
      const res = parseAndValidateDueDate(input, {
        timezone: 'Asia/Kolkata',
        nowMs: fixedNow,
      });
      assert.ok(res.error, `Expected rejection for dueDate=${JSON.stringify(input)}`);
    }

    // Unsupported timezone rejected
    assert.equal(isValidIanaTimezone('Mars/Olympus'), false);
    assert.ok(
      parseAndValidateDueDate('2026-12-31', {
        timezone: 'Mars/Olympus',
        nowMs: fixedNow,
      }).error
    );
  });

  it('enforces shop-local today/yesterday validation on POST /api/debts, defaults legacy shops, and ignores client timezone/shopId', async () => {
    const now = new Date();
    const istToday = getCalendarDateInTimezone(now, 'Asia/Kolkata');
    const istYesterday = getCalendarDateInTimezone(
      new Date(zonedStartOfDayUtcMs(
        Number(istToday.slice(0, 4)),
        Number(istToday.slice(5, 7)),
        Number(istToday.slice(8, 10)) - 1,
        'Asia/Kolkata'
      ) + 12 * 3_600_000),
      'Asia/Kolkata'
    );

    // IST shop: today accepted, stored as canonical UTC midnight
    const todayRes = await request('POST', '/api/debts', {
      token: tokenIst,
      body: {
        customerId: customerIstId,
        amount: 200,
        description: 'Due today IST',
        dueDate: istToday,
        timezone: 'America/New_York', // client-supplied timezone MUST be ignored
        shopId: shopNyId, // client-supplied shopId MUST be ignored
      },
    });
    assert.equal(todayRes.status, 201);
    assert.equal(todayRes.data.shopId, shopIstId);
    assert.equal(todayRes.data.dueDate, `${istToday}T00:00:00.000Z`);

    // IST shop: yesterday rejected even when client tries to spoof timezone
    const yestRes = await request('POST', '/api/debts', {
      token: tokenIst,
      body: {
        customerId: customerIstId,
        amount: 200,
        description: 'Due yesterday IST',
        dueDate: istYesterday,
        timezone: 'Pacific/Honolulu',
      },
    });
    assert.equal(yestRes.status, 400);

    // Timestamp-based dueDate rejected on API
    const tsRes = await request('POST', '/api/debts', {
      token: tokenIst,
      body: {
        customerId: customerIstId,
        amount: 200,
        description: 'Timestamp due date',
        dueDate: `${istToday}T10:00:00Z`,
      },
    });
    assert.equal(tsRes.status, 400);

    // Legacy shop without persisted timezone defaults cleanly to Asia/Kolkata
    const legacyRaw = await Shop.collection.findOne({
      _id: new mongoose.Types.ObjectId(shopLegacyId),
    });
    assert.equal(legacyRaw.timezone, undefined);
    const legacyTodayRes = await request('POST', '/api/debts', {
      token: tokenLegacy,
      body: {
        customerId: customerLegacyId,
        amount: 150,
        description: 'Legacy default TZ debt',
        dueDate: istToday,
      },
    });
    assert.equal(legacyTodayRes.status, 201);
    assert.equal(legacyTodayRes.data.dueDate, `${istToday}T00:00:00.000Z`);

    // NY shop uses America/New_York calendar date
    const nyToday = getCalendarDateInTimezone(now, 'America/New_York');
    const nyTodayRes = await request('POST', '/api/debts', {
      token: tokenNy,
      body: {
        customerId: customerNyId,
        amount: 300,
        description: 'Due today NY',
        dueDate: nyToday,
      },
    });
    assert.equal(nyTodayRes.status, 201);
    assert.equal(nyTodayRes.data.dueDate, `${nyToday}T00:00:00.000Z`);
    assert.equal(DEFAULT_SHOP_TIMEZONE, 'Asia/Kolkata');
  });

  it('matches Python compute_repayment_deadline across Asia/Kolkata and America/New_York (including DST and grace days)', () => {
    const cases = [
      { dueDate: '2026-01-10T00:00:00Z', graceDays: 0, tz: 'Asia/Kolkata' },
      { dueDate: '2026-01-10T00:00:00Z', graceDays: 3, tz: 'Asia/Kolkata' },
      { dueDate: '2026-01-10T00:00:00Z', graceDays: 0, tz: 'America/New_York' },
      { dueDate: '2026-07-10T00:00:00Z', graceDays: 0, tz: 'America/New_York' },
      { dueDate: '2026-03-08T00:00:00Z', graceDays: 0, tz: 'America/New_York' }, // spring-forward
      { dueDate: '2026-03-08T00:00:00Z', graceDays: 2, tz: 'America/New_York' },
      { dueDate: '2026-11-01T00:00:00Z', graceDays: 0, tz: 'America/New_York' }, // fall-back
      { dueDate: '2028-02-29T00:00:00Z', graceDays: 1, tz: 'America/New_York' }, // leap year
    ];

    const pythonScript = `
import json, sys
from src.labeling import compute_repayment_deadline
cases = json.loads(sys.argv[1])
out = []
for c in cases:
    dl = compute_repayment_deadline(c["dueDate"], grace_days=c["graceDays"], timezone_name=c["tz"])
    out.append(dl.isoformat())
print(json.dumps(out))
`;
    const pyOutput = execFileSync(
      'python',
      ['-c', pythonScript, JSON.stringify(cases)],
      { cwd: ML_DIR, encoding: 'utf8' }
    );
    const pyDeadlines = JSON.parse(pyOutput);

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      const pyMs = Date.parse(pyDeadlines[i]); // truncates .999999 to .999ms
      const jsInclusiveMs = computeRepaymentDeadlineMs(c.dueDate, c.graceDays, c.tz);
      const jsExclusiveMs = computeRepaymentDeadlineExclusiveMs(c.dueDate, c.graceDays, c.tz);

      assert.equal(
        jsInclusiveMs,
        pyMs,
        `Mismatch for ${JSON.stringify(c)}: JS=${new Date(jsInclusiveMs).toISOString()} PY=${pyDeadlines[i]}`
      );
      assert.equal(jsExclusiveMs, jsInclusiveMs + 1);
    }

    // Legacy UTC-midnight due date preserves intended calendar date even in America/New_York
    const partsNy = getDueDateCalendarParts('2026-12-31T00:00:00.000Z', 'America/New_York');
    assert.deepEqual(partsNy, { year: 2026, month: 12, day: 31 });
  });
});
