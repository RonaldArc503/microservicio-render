const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { authentication, cloudPublicId, sign, validReceipt, reserveUpload, saveHaircut, reserveGeneration, weekKey, weekStart } = require('./security');

test('upload receipt cannot be forged or reused for another asset', () => {
  const signature = sign({ public_id: 'owned', version: 123 }, 'test-secret');
  assert.equal(validReceipt('owned', 123, signature, 'test-secret'), true);
  assert.equal(validReceipt('other', 123, signature, 'test-secret'), false);
  assert.equal(validReceipt('owned', 123, 'a'.repeat(40), 'test-secret'), false);
});
test('Cloudinary URLs reject spoofed hosts, other clouds and local URLs', () => {
  for (const url of ['http://127.0.0.1/a', 'https://res.cloudinary.com.evil.test/cloud/image/upload/a.jpg', 'https://res.cloudinary.com/other/image/upload/a.jpg', 'https://res.cloudinary.com@evil.test/cloud/image/upload/a.jpg']) assert.throws(() => cloudPublicId(url, 'cloud'));
  assert.equal(cloudPublicId('https://res.cloudinary.com/cloud/image/upload/f_auto,q_auto/v123/folder/photo.jpg', 'cloud'), 'folder/photo');
});
test('weekly boundaries use Monday at 00:00 El Salvador', () => {
  assert.equal(new Date(weekStart(Date.parse('2026-10-26T05:59:59Z'))).toISOString(), '2026-10-19T06:00:00.000Z');
  assert.equal(new Date(weekStart(Date.parse('2026-10-26T06:00:00Z'))).toISOString(), '2026-10-26T06:00:00.000Z');
});
test('authentication rejects anonymous, revoked, disabled and missing App Check', async () => {
  const run = async (headers, overrides = {}) => {
    let verified = false;
    const middleware = authentication({ auth: { verifyIdToken: async () => ({ uid: 'client' }) }, db: { doc: () => ({ get: async () => ({ exists: true, data: () => ({ status: 'ACTIVE' }) }) }) }, appCheck: { verifyToken: async () => { verified = true; } }, ...overrides });
    let error;
    await middleware({ headers }, {}, e => { error = e; });
    return { error, verified };
  };
  assert.equal((await run({})).error.status, 401);
  assert.equal((await run({ authorization: 'Bearer test' }, { auth: { verifyIdToken: async () => { throw Error('revoked'); } } })).error.status, 401);
  assert.equal((await run({ authorization: 'Bearer test' }, { db: { doc: () => ({ get: async () => ({ exists: true, data: () => ({ status: 'DISABLED' }) }) }) } })).error.status, 403);
  assert.equal((await run({ authorization: 'Bearer test' }, { requireAppCheck: true })).error.status, 401);
  assert.equal((await run({ authorization: 'Bearer test', 'x-firebase-appcheck': 'attestation' }, { requireAppCheck: true })).verified, true);
});

test('real Firestore transactions enforce quotas, receipts and 200 concurrent HTTP requests', { skip: !process.env.FIRESTORE_EMULATOR_HOST, timeout: 300000 }, async t => {
  // Refuse to use these tests with any production project or credentials.
  assert.equal(process.env.GCLOUD_PROJECT, 'demo-guerrero-audit');
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore, Timestamp } = require('firebase-admin/firestore');
  const adminApp = initializeApp({ projectId: 'demo-guerrero-audit' }, 'security-tests');
  const db = getFirestore(adminApp);
  const prefix = `test-${crypto.randomUUID()}`;
  const uid = `${prefix}-photos`;
  await t.test('unfinished uploads do not count and five concurrent saves accept only three', async () => {
    const sessions = await Promise.all(Array.from({ length: 5 }, (_, i) => reserveUpload(db, uid, 'haircut', 'cloud', `photo-${i}`)));
    const bodies = sessions.map(({ publicId }) => ({
      uploadId: publicId.split('/').at(-1), publicId, version: 123, signature: sign({ public_id: publicId, version: 123 }, 'test-secret')
    }));
    const attempts = await Promise.allSettled(bodies.map(body => saveHaircut(db, uid, body, 'cloud', 'test-secret')));
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 3);
    for (const attempt of attempts.filter(r => r.status === 'rejected')) assert.equal(attempt.reason.status, 429);
    assert.equal((await db.collection(`users/${uid}/haircuts`).get()).size, 3);
    const idx = attempts.findIndex(r => r.status === 'fulfilled');
    assert.equal((await saveHaircut(db, uid, bodies[idx], 'cloud', 'test-secret')).id, attempts[idx].value.id);
    await assert.rejects(saveHaircut(db, 'another-user', bodies[idx], 'cloud', 'test-secret'), { status: 403 });
    await assert.rejects(reserveUpload(db, uid, 'haircut', 'cloud', 'full'), { status: 429 });
  });
  await t.test('legacy photos count toward the first weekly quota', async () => {
    const legacyUid = `${prefix}-legacy`;
    const batch = db.batch();
    for (let i = 0; i < 3; i++) batch.set(db.doc(`users/${legacyUid}/haircuts/legacy-${i}`), { createdAt: Timestamp.now() });
    await batch.commit();
    await assert.rejects(reserveUpload(db, legacyUid, 'haircut', 'cloud', 'fourth'), { status: 429 });
  });
  await t.test('AI daily limit and idempotency persist across requests', async () => {
    const user = `${prefix}-ai-limit`;
    const first = await reserveGeneration(db, user, 'same-request', 'fingerprint', 1);
    await first.ref.update({ status: 'DONE', result: { success: true } });
    assert.equal((await reserveGeneration(db, user, 'same-request', 'fingerprint', 1)).cached.success, true);
    await assert.rejects(reserveGeneration(db, user, 'same-request', 'different', 1), { status: 409 });
    await assert.rejects(reserveGeneration(db, user, 'next', 'fingerprint', 1), { status: 429 });
  });
  await t.test('legacy URL cannot authorize deletion of another user asset', async () => {
    const { createApp } = require('./app');
    const user = `${prefix}-legacy-delete`;
    await db.doc(`users/${user}/haircuts/legacy`).set({ imageUrl: 'https://res.cloudinary.com/cloud/image/upload/v123/guerrero/users/another/haircut/private.jpg' });
    let destroyCalls = 0;
    const app = createApp({ db, env: { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_SECRET: 'test-secret', CLOUDINARY_API_KEY: 'test-key', CLOUDINARY_UPLOAD_PRESET: 'signed' },
      authenticate: (req, res, next) => { req.user = { uid: user, role: 'client' }; next(); },
      fetch: async () => { destroyCalls++; throw Error('Must not destroy an unverified asset'); } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/haircuts/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ haircutId: 'legacy' }) });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).assetDeleted, false);
      assert.equal(destroyCalls, 0);
      assert.equal((await db.doc(`users/${user}/haircuts/legacy`).get()).exists, false);
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  });
  await t.test('verified deletion removes the photo and restores its slot despite stale counts', async () => {
    const { createApp } = require('./app');
    const user = `${prefix}-verified-delete`;
    const publicId = `guerrero/users/${user}/haircut/owned`;
    const photo = db.doc(`users/${user}/haircuts/owned`);
    const wall = db.doc(`wall_posts/${user}_owned`);
    const current = Timestamp.now();
    await photo.set({ publicId, imageUrl: `https://res.cloudinary.com/cloud/image/upload/v123/${publicId}.jpg`, createdAt: current });
    await db.doc(`users/${user}/haircuts/existing-1`).set({ createdAt: current });
    await db.doc(`users/${user}/haircuts/existing-2`).set({ createdAt: current });
    await db.doc(`users/${user}/haircuts/last-week`).set({ createdAt: Timestamp.fromMillis(weekStart() - 1) });
    await db.doc(`users/${user}/mediaLimits/week-${weekKey()}`).set({ committed: 4, reservations: { abandoned: Date.now() + 600000 } });
    await wall.set({ userId: user });
    await assert.rejects(reserveUpload(db, user, 'haircut', 'cloud', 'replacement'), { status: 429 });
    let destroyCalls = 0;
    const app = createApp({ db, env: { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_SECRET: 'test-secret', CLOUDINARY_API_KEY: 'test-key', CLOUDINARY_UPLOAD_PRESET: 'signed' },
      authenticate: (req, res, next) => { req.user = { uid: user, role: 'client' }; next(); },
      fetch: async (url, options) => {
        destroyCalls++;
        assert.equal(url, 'https://api.cloudinary.com/v1_1/cloud/image/destroy');
        assert.equal(options.body.get('public_id'), publicId);
        assert.equal(options.body.get('signature'), sign({ public_id: publicId, timestamp: options.body.get('timestamp'), invalidate: true }, 'test-secret'));
        return { ok: true, json: async () => ({ result: 'ok' }) };
      } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    try {
      const health = await fetch(`http://127.0.0.1:${server.address().port}/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { status: 'ok', haircutsPerWeek: 3 });
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/haircuts/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ haircutId: 'owned' }) });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).assetDeleted, true);
      assert.equal(destroyCalls, 1);
      assert.equal((await photo.get()).exists, false);
      assert.equal((await wall.get()).exists, false);
      const session = await reserveUpload(db, user, 'haircut', 'cloud', 'replacement');
      const receipt = { uploadId: 'replacement', publicId: session.publicId, version: 123, signature: sign({ public_id: session.publicId, version: 123 }, 'test-secret') };
      assert.equal((await saveHaircut(db, user, receipt, 'cloud', 'test-secret')).id, 'replacement');
      await assert.rejects(reserveUpload(db, user, 'haircut', 'cloud', 'over-limit'), { status: 429 });
      assert.equal((await db.doc(`users/${user}/haircuts/last-week`).get()).exists, true);
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  });
  await t.test('records expose only client names and IDs to staff and reserve deletion for admins', async () => {
    const { createApp } = require('./app');
    const start = 'zz-records-' + crypto.randomUUID();
    const ids = Array.from({ length: 201 }, (_, i) => start + '-' + String(i).padStart(3, '0'));
    const [owner, other] = ids;
    const barber = start + '-barber';
    const admin = start + '-admin';
    const disabled = start + '-disabled';
    const batch = db.batch();
    for (const [index, id] of ids.entries()) {
      batch.set(db.doc(`users/${id}`), {
        name: 'Cliente ' + index, role: index === 200 ? 'Client' : 'client',
        status: index === 200 ? 'DISABLED' : 'ACTIVE', email: 'private@example.invalid'
      });
    }
    for (const [uid, role, status] of [[barber, 'BARBER', 'ACTIVE'], [admin, 'admin', 'ACTIVE'], [disabled, 'barber', 'DISABLED']]) {
      batch.set(db.doc(`users/${uid}`), { name: 'Staff', role, status });
    }
    const publicId = `guerrero/users/${owner}/haircut/owned`;
    const photo = db.doc(`users/${owner}/haircuts/owned`);
    const wall = db.doc(`wall_posts/${owner}_owned`);
    const otherPhoto = db.doc(`users/${other}/haircuts/owned`);
    batch.set(photo, { publicId, imageUrl: `https://res.cloudinary.com/cloud/image/upload/v123/${publicId}.jpg` });
    batch.set(wall, { userId: owner });
    batch.set(otherPhoto, { imageUrl: 'https://example.invalid/other.jpg' });
    await batch.commit();

    const destroyed = [];
    const app = createApp({ db, env: { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_SECRET: 'test-secret', CLOUDINARY_API_KEY: 'test-key', CLOUDINARY_UPLOAD_PRESET: 'signed' },
      authenticate: authentication({ db, auth: { verifyIdToken: async uid => ({ uid }) } }),
      fetch: async (_, options) => {
        destroyed.push(options.body.get('public_id'));
        return { ok: true, json: async () => ({ result: 'ok' }) };
      } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const post = async (path, uid, body) => {
      const headers = { 'Content-Type': 'application/json' };
      if (uid) headers.Authorization = `Bearer ${uid}`;
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    };
    try {
      const directory = 'expedientes/clients';
      assert.equal((await post(directory, null, {})).status, 401);
      assert.equal((await post(directory, owner, {})).status, 403);
      assert.equal((await post(directory, disabled, {})).status, 403);
      const first = await post(directory, barber, { after: start });
      assert.equal(first.status, 200);
      assert.equal(first.data.canDelete, false);
      assert.deepEqual(first.data.clients, ids.slice(0, 200).map((id, i) => ({ id, name: 'Cliente ' + i })));
      const second = await post(directory, admin, { after: first.data.next });
      assert.equal(second.status, 200);
      assert.equal(second.data.canDelete, true);
      assert.deepEqual(second.data.clients, [{ id: ids.at(-1), name: 'Cliente 200' }]);
      assert.equal(second.data.next, null);

      assert.equal((await post('media/upload-signature', barber, { purpose: 'haircut', uploadId: 'new' })).status, 403);
      assert.equal((await post('haircuts', barber, {})).status, 403);
      assert.equal((await post('haircuts/delete', barber, { haircutId: 'owned' })).status, 403);
      const target = { clientId: owner, haircutId: 'owned' };
      for (const uid of [barber, other, disabled]) assert.equal((await post('haircuts/delete', uid, target)).status, 403);
      assert.equal((await post('haircuts/delete', admin, { ...target, clientId: barber })).status, 404);
      assert.equal((await photo.get()).exists, true);
      assert.equal((await wall.get()).exists, true);
      assert.deepEqual(destroyed, []);

      assert.equal((await post('haircuts/delete', admin, target)).status, 200);
      assert.equal((await post('haircuts/delete', admin, target)).status, 200);
      assert.equal((await photo.get()).exists, false);
      assert.equal((await wall.get()).exists, false);
      assert.equal((await otherPhoto.get()).exists, true);
      assert.deepEqual(destroyed, [publicId]);
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  });
  await t.test('200 requests bound provider concurrency and safely reject overload', async () => {
    const { createApp } = require('./app');
    const batch = db.batch();
    for (let i = 0; i < 200; i++) batch.set(db.doc(`users/${prefix}-${i}/mediaUploads/upload`), { publicId: `guerrero/users/${prefix}-${i}/tryon/upload` });
    await batch.commit();
    let active = 0, peak = 0, calls = 0;
    const app = createApp({ db, env: { CLOUDINARY_CLOUD_NAME: 'cloud', CLOUDINARY_API_SECRET: 'test-secret', CLOUDINARY_API_KEY: 'test-key', CLOUDINARY_UPLOAD_PRESET: 'signed', FAL_KEY: 'fake', MAX_ACTIVE_GENERATIONS: '4' },
      authenticate: (req, res, next) => { req.user = { uid: req.headers['test-user'] }; next(); },
      ai: { config() {}, async subscribe() { active++; calls++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 150)); active--; return { data: { images: [{ url: 'https://example.invalid/result.jpg' }] } }; } }, resolveMask: async () => null });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const responses = await Promise.all(Array.from({ length: 200 }, (_, i) => fetch(`${base}/api/generar-corte`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Test-User': `${prefix}-${i}`, 'Idempotency-Key': 'generation' }, body: JSON.stringify({ imageUrl: `https://res.cloudinary.com/cloud/image/upload/v123/guerrero/users/${prefix}-${i}/tryon/upload.jpg`, corteId: 'textured_crop' }) })));
      assert.ok(peak <= 4 && peak > 0);
      assert.ok(calls < 200);
      assert.ok(responses.every(r => [200, 429].includes(r.status)));
      assert.ok(responses.some(r => r.status === 429));
      for (const r of responses) await r.text();
    } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); }
  });
  await db.terminate();
  await deleteApp(adminApp);
});
