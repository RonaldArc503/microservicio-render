const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { DAYS, MESSAGES, stageFor, updatePreferences, sendReminder, validateReminder, runReminders } = require('./reminders');
const DAY = 86400000;
const cutAt = Date.parse('2026-12-01T16:00:00Z'); // 10:00 El Salvador.

test('only days 6, 7, 8 and 11 are eligible, then the campaign stops', () => {
  for (let day = 0; day < 60; day++) assert.equal(stageFor(cutAt, cutAt + day * DAY), DAYS.includes(day) ? day : null);
  assert.equal(Object.keys(MESSAGES).length, 4);
  assert.match(MESSAGES[11].body, /otro barbero/);
});
test('calendar boundaries use El Salvador and do not send at night or for future cuts', () => {
  assert.equal(stageFor(cutAt, cutAt - DAY), null);
  assert.equal(stageFor(cutAt, Date.parse('2026-12-07T15:59:59Z')), null);
  assert.equal(stageFor(cutAt, Date.parse('2026-12-07T16:00:00Z')), 6);
  assert.equal(stageFor(cutAt, Date.parse('2026-12-08T00:59:59Z')), 6);
  assert.equal(stageFor(cutAt, Date.parse('2026-12-08T01:00:00Z')), null);
  assert.equal(stageFor(cutAt, Date.parse('2026-12-08T16:00:00Z')), 7);
});

test('notification campaigns with real Firestore transactions', { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 300000 }, async t => {
  assert.equal(process.env.GCLOUD_PROJECT, 'demo-guerrero-audit');
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore, Timestamp } = require('firebase-admin/firestore');
  const app = initializeApp({ projectId: 'demo-guerrero-audit' }, 'reminder-tests');
  const db = getFirestore(app);
  const prefix = `reminder-${crypto.randomUUID()}`;
  const sent = [];
  const messaging = { send: async message => { sent.push(message); return 'fake-message'; } };
  const uid = name => `${prefix}-${name}`;
  const token = 'fake-fcm-token-with-sufficient-length';
  const setup = async (user, eventAt = cutAt) => {
    await db.doc(`users/${user}`).set({ uid: user, role: 'client', status: 'ACTIVE' });
    await db.doc(`loyaltyAccounts/${user}`).set({ lastTransactionId: 'first-cut', lastRedemptionId: null });
    await db.doc(`loyaltyAccounts/${user}/transactions/first-cut`).set({ clientId: user, type: 'EARN', serviceId: 'reminder-haircut', createdAt: Timestamp.fromMillis(eventAt) });
    await updatePreferences(db, user, { action: 'enable', installationId: 'phone-one', token }, eventAt);
  };
  await db.doc('services/reminder-haircut').set({ countsAsHaircut: true });
  try {
    await t.test('each stage sends once even when two jobs run concurrently', async () => {
      const user = uid('sequence');
      await setup(user);
      for (let day = 0; day <= 20; day++) {
        const before = sent.length;
        const now = cutAt + day * DAY;
        await Promise.all([sendReminder(db, messaging, user, now), sendReminder(db, messaging, user, now)]);
        assert.equal(sent.length - before, DAYS.includes(day) ? 1 : 0, `day ${day}`);
      }
      const deliveries = await db.collection(`cutReminders/${user}/deliveries`).get();
      assert.equal(deliveries.size, 4);
    });
    await t.test('new cut invalidates queued old messages and starts a new four-stage cycle', async () => {
      const user = uid('reset');
      await setup(user);
      await sendReminder(db, messaging, user, cutAt + 6 * DAY);
      const oldMessage = sent.at(-1).data;
      assert.equal((await validateReminder(db, user, oldMessage, cutAt + 6 * DAY)).valid, true);
      await db.doc(`loyaltyAccounts/${user}/transactions/second-cut`).set({ clientId: user, type: 'EARN', createdAt: Timestamp.fromMillis(cutAt + 6 * DAY) });
      await db.doc(`loyaltyAccounts/${user}`).update({ lastTransactionId: 'second-cut' });
      assert.equal((await validateReminder(db, user, oldMessage, cutAt + 6 * DAY)).valid, false);
      assert.equal(await sendReminder(db, messaging, user, cutAt + 7 * DAY), false);
      assert.equal(await sendReminder(db, messaging, user, cutAt + 12 * DAY), true);
      assert.notEqual(sent.at(-1).data.key, oldMessage.key);
    });
    await t.test('pause survives new visits; resume skips old stages and never replays a sent stage', async () => {
      const user = uid('pause');
      await setup(user);
      await sendReminder(db, messaging, user, cutAt + 6 * DAY);
      const queued = sent.at(-1).data;
      await updatePreferences(db, user, { action: 'pause', installationId: 'phone-one' });
      assert.equal((await validateReminder(db, user, queued, cutAt + 6 * DAY)).valid, false);
      assert.equal(await sendReminder(db, messaging, user, cutAt + 7 * DAY), false);
      await updatePreferences(db, user, { action: 'enable', installationId: 'phone-one', token });
      assert.equal(await sendReminder(db, messaging, user, cutAt + 6 * DAY), false);
      assert.equal(await sendReminder(db, messaging, user, cutAt + 8 * DAY), true);
      const deliveries = await db.collection(`cutReminders/${user}/deliveries`).get();
      assert.deepEqual(deliveries.docs.map(d => d.data().day).sort(), [6, 8]);
      await updatePreferences(db, user, { action: 'pause', installationId: 'phone-one' });
      await db.doc(`loyaltyAccounts/${user}/transactions/new-while-paused`).set({ clientId: user, type: 'EARN', createdAt: Timestamp.fromMillis(cutAt + 9 * DAY) });
      await db.doc(`loyaltyAccounts/${user}`).update({ lastTransactionId: 'new-while-paused' });
      assert.equal(await sendReminder(db, messaging, user, cutAt + 15 * DAY), false);
    });
    await t.test('reward haircut resets reminders without changing loyalty lastVisitAt', async () => {
      const user = uid('reward');
      await setup(user);
      await db.doc(`loyaltyAccounts/${user}/transactions/redeem-cut`).set({ clientId: user, type: 'REWARD_REDEEMED', createdAt: Timestamp.fromMillis(cutAt + 5 * DAY) });
      await db.doc(`loyaltyAccounts/${user}`).update({ lastRedemptionId: 'redeem-cut' });
      assert.equal(await sendReminder(db, messaging, user, cutAt + 6 * DAY), false);
      assert.equal(await sendReminder(db, messaging, user, cutAt + 11 * DAY), true);
      const result = await validateReminder(db, user, sent.at(-1).data, cutAt + 11 * DAY);
      assert.equal(result.cutId, 'redeem-cut');
      assert.equal(result.day, 6);
    });
    await t.test('corrected visits, disabled accounts and explicitly non-haircut services do not send', async () => {
      const user = uid('eligibility');
      await setup(user);
      const correction = db.doc(`loyaltyAccounts/${user}/transactions/adjust_first-cut`);
      await correction.set({ type: 'ADMIN_ADJUSTMENT' });
      assert.equal(await sendReminder(db, messaging, user, cutAt + 6 * DAY), false);
      await correction.delete();
      await db.doc(`users/${user}`).update({ status: 'DISABLED' });
      assert.equal(await sendReminder(db, messaging, user, cutAt + 6 * DAY), false);
      await db.doc(`users/${user}`).update({ status: 'ACTIVE' });
      await db.doc('services/reminder-beard').set({ countsAsHaircut: false });
      await db.doc(`loyaltyAccounts/${user}/transactions/first-cut`).update({ serviceId: 'reminder-beard' });
      assert.equal(await sendReminder(db, messaging, user, cutAt + 6 * DAY), false);
    });
    await t.test('only the chosen phone receives messages and stale deliveries expire', async () => {
      const user = uid('device');
      await setup(user);
      await updatePreferences(db, user, { action: 'sync', installationId: 'other-phone', token: 'different-valid-token-value' });
      assert.equal((await db.doc(`cutReminders/${user}`).get()).data().installationId, 'phone-one');
      await sendReminder(db, messaging, user, cutAt + 6 * DAY);
      const message = sent.at(-1).data;
      assert.equal((await validateReminder(db, user, { ...message, installationId: 'other-phone' }, cutAt + 6 * DAY)).valid, false);
      assert.equal((await validateReminder(db, user, message, cutAt + 6 * DAY + 5 * 3600000)).valid, false);
      await updatePreferences(db, user, { action: 'enable', installationId: 'other-phone', token });
      assert.equal((await validateReminder(db, user, message, cutAt + 6 * DAY)).valid, false);
    });
    await t.test('a beard-only visit keeps the preceding haircut campaign', async () => {
      const user = uid('beard-after-cut');
      await setup(user);
      await db.doc('services/reminder-beard').set({ countsAsHaircut: false });
      await db.doc(`loyaltyAccounts/${user}/transactions/beard`).set({ clientId: user, type: 'EARN', serviceId: 'reminder-beard', createdAt: Timestamp.fromMillis(cutAt + 4 * DAY) });
      await db.doc(`loyaltyAccounts/${user}`).update({ lastTransactionId: 'beard' });
      assert.equal(await sendReminder(db, messaging, user, cutAt + 6 * DAY), true);
      const message = await validateReminder(db, user, sent.at(-1).data, cutAt + 6 * DAY);
      assert.equal(message.cutId, 'first-cut');
    });
    await t.test('failed FCM sends are not duplicated on job retry; invalid tokens are removed', async () => {
      const user = uid('invalid-token');
      await setup(user);
      let calls = 0;
      const invalid = { send: async () => { calls++; throw Object.assign(Error('invalid'), { code: 'messaging/registration-token-not-registered' }); } };
      assert.equal(await sendReminder(db, invalid, user, cutAt + 6 * DAY), false);
      assert.equal(await sendReminder(db, invalid, user, cutAt + 6 * DAY), false);
      assert.equal(calls, 1);
      assert.equal((await db.doc(`cutReminders/${user}`).get()).data().token, undefined);
    });
    await t.test('preferences endpoints use authenticated UID and never accept client campaign dates', async () => {
      const { createApp } = require('./app');
      const user = uid('route');
      await setup(user);
      const server = createApp({ db, authenticate: (req, res, next) => { req.user = { uid: user }; next(); } }).listen(0, '127.0.0.1');
      await new Promise(r => server.once('listening', r));
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/reminders/preferences`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'pause', installationId: 'phone-one', uid: 'some-other-user', cutAt: Date.now() }) });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).paused, true);
        assert.equal((await db.doc(`cutReminders/${user}`).get()).data().paused, true);
        assert.equal((await db.doc('cutReminders/some-other-user').get()).exists, false);
      } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); }
    });
    await t.test('scheduled job paginates beyond 200 users and continues after one failure', async () => {
      const batch = db.batch();
      for (let i = 0; i < 205; i++) batch.set(db.doc(`cutReminders/${prefix}-page-${String(i).padStart(3, '0')}`), { paused: true });
      await batch.commit();
      await setup(uid('job-error'), cutAt + 3 * DAY);
      const result = await runReminders(db, { send: async () => { throw Error('Simulated FCM outage'); } }, cutAt + 9 * DAY);
      assert.ok(result.checked >= 205);
      assert.equal(result.failures, 1);
    });
  } finally { await db.terminate(); await deleteApp(app); }
});
