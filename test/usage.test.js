// The title-bar meter's rows from a /usage answer, and the poller that keeps them current.
const test = require('node:test');
const assert = require('node:assert/strict');
const { usageRows, Usage } = require('../main/usage');

const R1 = '2026-10-02T15:00:00Z';
const R2 = '2026-10-08T09:00:00Z';

test('5H, Week and each per-model week, in that order', () => {
  const rows = usageRows({
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 42.4, resets_at: R1 },
      seven_day: { utilization: 18, resets_at: R2 },
      seven_day_opus: { utilization: 5, resets_at: R2 },
      model_scoped: [{ display_name: 'Fable', utilization: 30, resets_at: R2 }],
    },
  });
  assert.deepEqual(rows.map((r) => [r.label, r.pct, r.resetsAt]), [['5H', 42.4, R1], ['Week', 18, R2], ['Fable', 30, R2]]);
  assert.equal(rows[2].title, 'This week — Fable');
});

test('windows the account does not have are left out', () => {
  const rows = usageRows({ rate_limits: { five_hour: null, seven_day: { utilization: 0, resets_at: null } } });
  assert.deepEqual(rows.map((r) => [r.label, r.pct, r.resetsAt]), [['Week', 0, null]]);
});

test('no plan limits gives no rows', () => {
  assert.deepEqual(usageRows({ rate_limits_available: false, rate_limits: null }), []);
  assert.deepEqual(usageRows(null), []);
});

test('percent is clamped to 0-100', () => {
  const rows = usageRows({ rate_limits: { five_hour: { utilization: 130 }, seven_day: { utilization: -2 } } });
  assert.deepEqual(rows.map((r) => r.pct), [100, 0]);
});

test('a failed poll keeps the last numbers and reports the error', async () => {
  let answer = { ok: true, data: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 10, resets_at: R1 } } } };
  const calls = [];
  const u = new Usage({ control: async (req) => { calls.push(req); return answer; } });
  const seen = [];
  u.on('update', (s) => seen.push(s));
  await u.poll();
  assert.deepEqual(calls[0], { kind: 'usage', keep: true, lean: true });
  assert.equal(u.get().rows[0].pct, 10);
  answer = { ok: false, error: 'offline' };
  await u.poll();
  assert.equal(u.get().rows[0].pct, 10);
  assert.equal(u.get().error, 'offline');
  assert.equal(seen.length, 2);
});

test('overlapping polls share one request', async () => {
  let n = 0;
  const u = new Usage({ control: async () => { n++; await new Promise((r) => setTimeout(r, 10)); return { ok: true, data: {} }; } });
  await Promise.all([u.poll(), u.poll(), u.poll()]);
  assert.equal(n, 1);
});

test('the lean meter skips the transcript scan; the /usage popup asks for the limits breakdown', async () => {
  const { Chats } = require('../main/claude');
  const chats = new Chats();
  const seen = [];
  chats.probe = async () => ({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (o) => { seen.push(o); return {}; } });
  await chats.control({ kind: 'usage', keep: true, lean: true });
  await chats.control({ kind: 'usage', cwd: 'C:/x' });
  assert.deepEqual(seen, [{ skipBehaviors: true }, { skipBehaviors: false }]);
});

// A quick answer clears the 30-second guard: a timer left pending would hold the app's event loop
// (and this test process) open for 30 seconds after every usage poll.
test('a control call that is answered leaves no timer behind', async () => {
  const { Chats } = require('../main/claude');
  const chats = new Chats();
  chats.probe = async () => ({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}) });
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timers();
  const r = await chats.control({ kind: 'usage', keep: true, lean: true });
  assert.equal(r.ok, true);
  assert.equal(timers(), before);
});
