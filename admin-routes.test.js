const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { authentication } = require('./security');

async function server(t, db, options = {}) {
  const authorize = authentication({
    auth: { verifyIdToken: async token => ({ uid: token, email: token + '@example.invalid' }) },
    db: { doc: path => ({ get: async () => ({
      exists: true, data: () => ({ role: path.split('/').at(-1), status: path.endsWith('/disabled') ? 'DISABLED' : 'ACTIVE' })
    }) }) }
  });
  const app = createApp({ db, authenticate: authorize, ...options });
  const http = app.listen(0, '127.0.0.1');
  t.after(() => http.close());
  await new Promise(resolve => http.once('listening', resolve));
  const post = async (path, body, actor = 'admin') => {
    const headers = { 'Content-Type': 'application/json' };
    if (actor) headers.Authorization = 'Bearer ' + actor;
    const response = await fetch(`http://127.0.0.1:${http.address().port}/api/admin/${path}`, {
      method: 'POST', headers, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  post.origin = 'http://127.0.0.1:' + http.address().port;
  return post;
}

test('legacy gallery mutation routes are disabled for administrators', async t => {
  const post = await server(t, {});
  for (const action of ['sign', 'save', 'retire']) {
    assert.equal((await post('gallery/' + action, {})).status, 410);
    assert.equal((await post('gallery/' + action, {}, 'client')).status, 403);
  }
});

test('manages category availability and preserves photos under their stable category id', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST
}, async t => {
  assert.equal(process.env.GCLOUD_PROJECT, 'demo-guerrero-audit');
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const app = initializeApp({ projectId: process.env.GCLOUD_PROJECT }, 'gallery-category-test');
  const db = getFirestore(app);
  const settings = db.doc('gallerySettings/categories');
  t.after(async () => { await settings.delete(); await deleteApp(app); });
  const env = { CLOUDINARY_CLOUD_NAME: 'x5mkmw7u', CLOUDINARY_API_KEY: 'test',
    CLOUDINARY_API_SECRET: 'test', CLOUDINARY_UPLOAD_PRESET: 'test' };
  const post = await server(t, db, { env, fetch: async (_url, { body }) => Response.json({
    public_id: body.get('public_id'), asset_folder: body.get('asset_folder'), version: 123, format: 'webp',
  }) });
  const directory = async () => (await (await fetch(post.origin + '/api/gallery/categories')).json()).categories;
  assert.ok((await directory()).some(row => row.id === 'rizados' && row.active));
  assert.deepEqual((await (await fetch(post.origin + '/api/gallery')).json()).categories, await directory());
  const create = { action: 'create', name: 'Rizos de prueba' };
  assert.equal((await post('catalog/categories', create, 'barber')).status, 403);
  assert.equal((await post('catalog/categories', create)).status, 200);
  const id = 'rizos_de_prueba';
  const rename = { action: 'rename', id, name: 'Rizos personalizados' };
  assert.equal((await post('catalog/categories', rename)).status, 200);
  const input = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOhQAAAAASUVORK5CYII=', 'base64');
  const key = crypto.randomUUID();
  const upload = (idempotencyKey = key) => fetch(post.origin + '/api/admin/catalog/photos?category=' + id + '&title=Prueba', {
    method: 'POST', body: input, headers: { Authorization: 'Bearer admin', 'Content-Type': 'image/png', 'Idempotency-Key': idempotencyKey },
  });
  const response = await upload();
  assert.equal(response.status, 200);
  const photo = await response.json();
  const availability = { action: 'availability', id, active: false };
  assert.equal((await post('catalog/categories', availability)).status, 200);
  assert.equal((await upload(crypto.randomUUID())).status, 409);
  assert.deepEqual(await (await upload()).json(), photo);
  assert.equal((await db.doc('galleryPhotos/' + photo.id).get()).get('category'), id);
  assert.equal((await directory()).find(row => row.id === id).active, false);
  assert.equal((await post('catalog/categories', { ...availability, active: true })).status, 200);
  assert.deepEqual((await directory()).find(row => row.id === id), { id, name: rename.name, active: true });
  await db.doc('galleryPhotos/' + photo.id).delete();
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

test('publishes an optimized image to the new catalog and hides it without touching legacy routes', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST
}, async t => {
  assert.equal(process.env.GCLOUD_PROJECT, 'demo-guerrero-audit');
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const app = initializeApp({ projectId: process.env.GCLOUD_PROJECT }, 'gallery-panel-test');
  const db = getFirestore(app);
  t.after(() => deleteApp(app));
  const env = { CLOUDINARY_CLOUD_NAME: 'x5mkmw7u', CLOUDINARY_API_KEY: 'test',
    CLOUDINARY_API_SECRET: 'test', CLOUDINARY_UPLOAD_PRESET: 'test' };
  let uploads = 0;
  const send = async (url, request) => {
    uploads++;
    assert.equal(url, 'https://api.cloudinary.com/v1_1/x5mkmw7u/image/upload');
    assert.equal(request.body.get('asset_folder'), 'guerrero/galeria/hombre');
    assert.equal(request.body.get('transformation'), 'c_limit,w_1600,h_1600/f_webp');
    assert.equal(request.body.get('file').type, 'image/png');
    return Response.json({ public_id: request.body.get('public_id'), version: 123, format: 'webp', asset_folder: 'guerrero/galeria/hombre' });
  };
  const post = await server(t, db, { env, fetch: send });
  const imageHeader = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOhQAAAAASUVORK5CYII=', 'base64');
  const image = Buffer.alloc(7 * 1024 * 1024);
  imageHeader.copy(image);
  const key = crypto.randomUUID();
  const upload = (actor, title = 'Corte nuevo', body = image) => fetch(post.origin + '/api/admin/catalog/photos?category=hombre&title=' + encodeURIComponent(title), {
    method: 'POST', body, headers: { Authorization: 'Bearer ' + actor, 'Content-Type': 'image/png', 'Idempotency-Key': key }
  });
  assert.equal((await upload('client')).status, 403);
  assert.equal((await upload('admin', 'Corte nuevo', Buffer.from('fake png'))).status, 415);
  const oversize = await upload('admin', 'Corte nuevo', Buffer.concat([image, Buffer.alloc(1)]));
  assert.equal(oversize.status, 413);
  assert.match((await oversize.json()).error, /7 MB/);
  const response = await upload('admin');
  assert.equal(response.status, 200, await response.clone().text());
  const photo = await response.json();
  assert.match(photo.imageUrl, /x5mkmw7u\/image\/upload\/v123\/guerrero\/galeria\/hombre\/.+\.webp$/);
  assert.equal((await (await upload('admin')).json()).id, photo.id);
  assert.equal((await upload('admin', 'Otro título')).status, 409);
  assert.equal(uploads, 1);
  const catalog = async () => (await (await fetch(post.origin + '/api/gallery')).json()).rows;
  assert.equal((await catalog()).find(row => row.id === photo.id).title, 'Corte nuevo');
  assert.equal((await post('catalog/photos/retire', { id: photo.id })).status, 200);
  assert.ok(!(await catalog()).some(row => row.id === photo.id));
  assert.equal((await post('catalog/photos/category', { id: photo.id, category: 'ninos' })).status, 409);
});

test('changes a catalog category without replacing the image and can still delete it', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST
}, async t => {
  assert.equal(process.env.GCLOUD_PROJECT, 'demo-guerrero-audit');
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore, Timestamp } = require('firebase-admin/firestore');
  const app = initializeApp({ projectId: process.env.GCLOUD_PROJECT }, 'gallery-delete-test');
  const db = getFirestore(app);
  t.after(() => deleteApp(app));
  const env = { CLOUDINARY_CLOUD_NAME: 'x5mkmw7u', CLOUDINARY_API_KEY: 'test',
    CLOUDINARY_API_SECRET: 'test', CLOUDINARY_UPLOAD_PRESET: 'test' };
  const destroyed = [];
  let uploadCount = 0;
  const send = async (url, request) => {
    if (url.endsWith('/image/upload')) {
      uploadCount++;
      return Response.json({ public_id: request.body.get('public_id'), asset_folder: request.body.get('asset_folder'),
        version: 123, format: 'webp' });
    }
    assert.equal(url, 'https://api.cloudinary.com/v1_1/x5mkmw7u/image/destroy');
    assert.equal(request.body.get('invalidate'), 'true');
    destroyed.push(request.body.get('public_id'));
    if (destroyed.length === 1) throw new Error('Response lost after deletion');
    return Response.json({ result: 'not found' });
  };

  const post = await server(t, db, { env, fetch: send });
  const photoBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOhQAAAAASUVORK5CYII=', 'base64');
  const key = crypto.randomUUID();
  const upload = () => fetch(post.origin + '/api/admin/catalog/photos?category=ninos&title=Ninos', {
    method: 'POST', body: photoBytes,
    headers: { Authorization: 'Bearer admin', 'Content-Type': 'image/png', 'Idempotency-Key': key }
  });
  const created = await upload();
  assert.equal(created.status, 200);
  const original = await created.json();
  const { id } = original;
  const otherId = 'a'.repeat(32);
  await db.doc('galleryPhotos/' + otherId).set({ category: 'hombre', title: 'Conservar', active: true,
    createdAt: Timestamp.fromMillis(100), imageUrl: 'https://res.cloudinary.com/drz8epbgr/image/upload/legacy.webp' });
  const move = (actor, input = { id, category: 'mujer' }) => post('catalog/photos/category', input, actor);
  assert.equal((await move(null)).status, 401);
  assert.equal((await move('barber')).status, 403);
  assert.equal((await move('client')).status, 403);
  assert.equal((await move('admin', { id, category: 'unknown' })).status, 400);
  assert.equal((await move('admin', { id: otherId, category: 'mujer' })).status, 400);
  const moved = await move('admin');
  assert.deepEqual(moved, { status: 200, body: { id, category: 'mujer' } });
  assert.deepEqual(await move('admin'), moved);
  const audit = await db.collection('adminAudit').where('targetId', '==', id).get();
  assert.deepEqual(audit.docs.filter(doc => doc.get('action') === 'IMAGE_CATEGORY_CHANGED').map(doc => doc.get('details')),
    [{ previousCategory: 'ninos', category: 'mujer' }]);
  const updated = (await (await fetch(post.origin + '/api/gallery')).json()).rows.find(photo => photo.id === id);
  assert.deepEqual(updated, { ...original, category: 'mujer' });
  assert.deepEqual(await (await upload()).json(), updated);
  assert.equal(uploadCount, 1);
  const remove = (id, actor) => post('catalog/photos/delete', { id }, actor);
  assert.equal((await remove(id, 'barber')).status, 403);
  assert.equal((await remove(id, 'client')).status, 403);
  assert.equal((await remove(otherId)).status, 400);
  assert.equal(destroyed.length, 0);
  assert.equal((await remove(id)).status, 502);
  const ref = db.doc('galleryPhotos/' + id);
  assert.equal((await ref.get()).get('active'), true);
  assert.equal((await move('admin', { id, category: 'rayas' })).status, 409);
  assert.equal((await upload()).status, 410);
  assert.deepEqual((await remove(id)).body, { success: true });
  assert.deepEqual((await remove(id)).body, { success: true });
  assert.deepEqual(destroyed, [`guerrero/galeria/ninos/${id}`, `guerrero/galeria/ninos/${id}`]);
  assert.equal((await upload()).status, 410);
  assert.equal(uploadCount, 1);
  assert.equal((await ref.get()).get('imageUrl'), undefined);
  assert.equal((await db.doc('adminAudit/catalog_deleted_' + id).get()).get('action'), 'IMAGE_DELETED');
  const gallery = await (await fetch(post.origin + '/api/gallery')).json();
  assert.ok(!gallery.rows.some(row => row.id === id));
  const page = await fetch(post.origin + '/api/gallery?after=' + id);
  assert.equal(page.status, 200);
  assert.ok((await page.json()).rows.some(row => row.id === otherId));
});

test('the public service catalog updates without authentication and omits inactive and internal data', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST
}, async t => {
  assert.equal(process.env.GCLOUD_PROJECT, 'demo-guerrero-audit');
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const app = initializeApp({ projectId: process.env.GCLOUD_PROJECT }, 'service-catalog-test');
  const db = getFirestore(app);
  t.after(() => deleteApp(app));
  const active = db.doc('services/test-public');
  const draft = db.doc('services/test-inactive');
  await active.set({
    active: true, name: 'Corte con tratamiento', price: 7.50, description: 'Cabello corto',
    durationMinutes: 30, category: 'cortes', countsAsHaircut: true, internal: 'private fixture'
  });
  await draft.set({ active: false, name: 'Borrador', price: 5, category: 'barba_rostro' });
  const post = await server(t, db);
  const request = () => fetch(post.origin + '/api/services', { headers: { Origin: 'https://guerrerobarbershopsv.web.app' } });
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { services: [{
    id: 'test-public', name: 'Corte con tratamiento', price: 7.50, description: 'Cabello corto',
    durationMinutes: 30, category: 'cortes'
  }] });
  await active.update({ price: 8 });
  assert.equal((await (await request()).json()).services[0].price, 8);
  await active.update({ active: false });
  assert.deepEqual(await (await request()).json(), { services: [] });
  await active.delete();
  await draft.delete();
});
