const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { authentication } = require('./security');

async function server(t, db) {
  const authorize = authentication({
    auth: { verifyIdToken: async token => ({ uid: token, email: token + '@example.invalid' }) },
    db: { doc: path => ({ get: async () => ({
      exists: true, data: () => ({ role: path.split('/').at(-1), status: path.endsWith('/disabled') ? 'DISABLED' : 'ACTIVE' })
    }) }) }
  });
  const app = createApp({ db, authenticate: authorize });
  const http = app.listen(0, '127.0.0.1');
  t.after(() => http.close());
  await new Promise(resolve => http.once('listening', resolve));
  return async (path, body, actor = 'admin') => {
    const headers = { 'Content-Type': 'application/json' };
    if (actor) headers.Authorization = 'Bearer ' + actor;
    const response = await fetch(`http://127.0.0.1:${http.address().port}/api/admin/${path}`, {
      method: 'POST', headers, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
}

test('legacy gallery mutation routes are disabled for administrators', async t => {
  const post = await server(t, {});
  for (const action of ['sign', 'save', 'retire']) {
    assert.equal((await post('gallery/' + action, {})).status, 410);
    assert.equal((await post('gallery/' + action, {}, 'client')).status, 403);
  }
});

test('admin movements and moderation operate on the local Firestore emulator', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST
}, async t => {
  assert.equal(process.env.GCLOUD_PROJECT, 'demo-guerrero-audit');
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore, Timestamp } = require('firebase-admin/firestore');
  const app = initializeApp({ projectId: process.env.GCLOUD_PROJECT }, 'admin-panel-test');
  const db = getFirestore(app);
  t.after(() => deleteApp(app));
  const uid = 'panel-test-user';
  const moment = Timestamp.fromMillis(Date.UTC(2026, 11, 3));
  const start = db.batch();
  start.set(db.doc(`cutReminders/${uid}`), { token: 'private-fixture', paused: false, updatedAt: moment });
  start.set(db.doc(`users/${uid}/haircuts/photo`), { imageUrl: 'https://example.invalid/private.jpg' });
  start.set(db.doc(`wall_posts/${uid}_photo`), { userId: uid, userName: 'Cliente', haircutId: 'photo', createdAt: moment });
  for (let i = 0; i < 26; i++) start.set(db.doc(`loyaltyAccounts/${uid}/transactions/earn-${i}`), {
    clientId: uid, type: 'EARN', createdAt: moment, internal: 'not projected'
  });
  await start.commit();
  const post = await server(t, db);
  assert.equal((await post('loyalty/movements', {}, 'barber')).status, 403);
  const first = await post('loyalty/movements', { type: 'EARN' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.rows.length, 25);
  assert.ok(first.body.rows.every(row => row.type === 'EARN' && !Object.hasOwn(row, 'internal')));
  const next = await post('loyalty/movements', { type: 'EARN', cursor: first.body.next });
  assert.equal(next.status, 200);
  assert.equal(next.body.rows.length, 1);
  assert.ok(!first.body.rows.some(row => row.id === next.body.rows[0].id));
  assert.equal((await post('wall/list', {}, 'client')).status, 403);
  const { body: listed } = await post('wall/list', {});
  assert.equal(listed.rows[0].id, uid + '_photo');
  assert.equal((await post('wall/retire', { id: listed.rows[0].id, reason: 'Fuera de tema', createdAt: listed.rows[0].createdAt })).status, 200);
  assert.equal((await db.doc(`wall_posts/${uid}_photo`).get()).exists, false);
  assert.equal((await db.doc(`users/${uid}/haircuts/photo`).get()).exists, true);
  const audited = await db.collection('adminAudit').where('action', '==', 'WALL_POST_REMOVED').get();
  assert.equal(audited.docs[0].get('details.reason'), 'Fuera de tema');
  assert.deepEqual((await post('reminders/status', { clientId: uid })).body,
    { configured: true, active: true, updatedAt: moment.toMillis() });
});
