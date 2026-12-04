const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { sign, authentication } = require('./security');

const env = { CLOUDINARY_CLOUD_NAME: 'local-cloud', CLOUDINARY_API_KEY: 'test-key',
  CLOUDINARY_API_SECRET: 'test-only', CLOUDINARY_GALLERY_UPLOAD_PRESET: 'signed-gallery' };

async function server(t, db, gallery) {
  const authorize = authentication({
    auth: { verifyIdToken: async token => ({ uid: token, email: token + '@example.invalid' }) },
    db: { doc: path => ({ get: async () => ({
      exists: true, data: () => ({ role: path.split('/').at(-1), status: path.endsWith('/disabled') ? 'DISABLED' : 'ACTIVE' })
    }) }) }
  });
  const app = createApp({ db, gallery, authenticate: authorize, env });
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

test('admin gallery signs a dedicated upload and saves, retries, edits and retires the shared catalog path', async t => {
  const rows = new Map();
  const audits = new Map();
  const gallery = { ref: path => ({ transaction: async update => {
    const data = update(rows.get(path) ?? null);
    if (data !== undefined) rows.set(path, data);
    return { committed: data !== undefined, snapshot: { val: () => rows.get(path) ?? null } };
  } }) };
  const db = { doc: path => ({ create: async data => {
    if (audits.has(path)) throw Object.assign(new Error('already exists'), { code: 6 });
    audits.set(path, data);
  } }) };
  const post = await server(t, db, gallery);
  const ref = { category: 'mis_cortes', id: '-testPhoto', operationId: 'first' };
  for (const [role, status] of [['', 401], ['barber', 403], ['client', 403], ['disabled', 403]]) {
    assert.equal((await post('gallery/sign', ref, role)).status, status);
  }
  assert.equal((await post('gallery/sign', { ...ref, category: 'el_muro' })).status, 400);
  const signed = await post('gallery/sign', ref);
  assert.equal(signed.status, 200);
  assert.equal(signed.body.params.overwrite, false);
  const publicId = signed.body.params.public_id;
  const upload = { publicId, version: 123, signature: sign({ public_id: publicId, version: 123 }, env.CLOUDINARY_API_SECRET) };
  const save = { ...ref, upload, title: 'Nuevo corte', description: '', active: true, create: true, expectedUpdatedAt: null };
  assert.equal((await post('gallery/save', { ...save, operationId: 'another' })).status, 400);
  assert.equal((await post('gallery/save', save)).status, 200);
  assert.equal((await post('gallery/save', save)).status, 200);
  assert.equal(audits.size, 1);
  const path = 'photos/mis_cortes/-testPhoto';
  assert.match(rows.get(path).imageUrl, /guerrero\/gallery\/mis_cortes/);
  const edit = { ...save, operationId: 'edit', create: false, title: 'Otro título', upload: null };
  assert.equal((await post('gallery/save', edit)).status, 409);
  assert.equal((await post('gallery/save', { ...edit, expectedUpdatedAt: rows.get(path).updatedAt })).status, 200);
  assert.equal(rows.get(path).imageUrl.endsWith(publicId + '.jpg'), true);
  const retire = { ...ref, operationId: 'retire', expectedUpdatedAt: rows.get(path).updatedAt };
  assert.equal((await post('gallery/retire', retire)).status, 200);
  assert.equal(rows.get(path).active, false);
  assert.equal(audits.size, 3);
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
