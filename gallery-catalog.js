const { createHash } = require('node:crypto');
const express = require('express');
const { FieldPath, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { cloudPublicId, documentId, httpError, sign } = require('./security');
const { installGalleryCategories, installGalleryCategoryAdmin, isCategoryId, readGalleryCategories, requireActiveCategory } = require('./gallery-categories');
const formats = {
  'image/jpeg': bytes => bytes[0] === 255 && bytes[1] === 216 && bytes.at(-2) === 255 && bytes.at(-1) === 217,
  'image/png': bytes => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  'image/webp': bytes => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
};
const cloudName = 'x5mkmw7u';
const maxPhotoMb = 7;
const photoId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const galleryPublicId = (category, id) => `guerrero/galeria/${category}/${id}`;
const deletionRequested = photo => photo?.deleting === true || Boolean(photo?.deletedAt);
const toPhoto = (id, photo) => ({
  id, category: photo.category, title: photo.title, imageUrl: photo.imageUrl, createdAt: photo.createdAt.toMillis()
});

function storedPhotoPublicId(photo, id) {
  const publicId = cloudPublicId(photo.imageUrl, cloudName);
  // The asset keeps its original folder and URL when the catalog category changes.
  const folder = publicId.split('/')[2];
  if (!isCategoryId(folder) || publicId !== galleryPublicId(folder, id)) {
    throw httpError(409, 'No se pudo verificar la foto.');
  }
  return publicId;
}

function installPublicGallery(app, { db, route }) {
  installGalleryCategories(app, { db, route });
  app.get('/api/gallery', route(async (req, res) => {
    const photos = db.collection('galleryPhotos');
    const { after } = req.query;
    let query = photos.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc');
    if (after !== undefined) {
      if (!photoId(after)) throw httpError(400, 'Página inválida.');
      const cursor = await photos.doc(after).get();
      if (!cursor.exists) throw httpError(400, 'Página inválida.');
      query = query.startAfter(cursor);
    }
    const [snapshot, categories] = await Promise.all([
      query.limit(51).get(), after === undefined ? readGalleryCategories(db) : undefined,
    ]);
    const page = snapshot.docs.slice(0, 50);
    res.set('Cache-Control', 'public, max-age=20, s-maxage=20');
    res.json({ rows: page.flatMap(doc => {
      const photo = doc.data();
      return photo.active === true ? [toPhoto(doc.id, photo)] : [];
    }), next: snapshot.size > 50 ? page.at(-1).id : null, ...(categories && { categories }) });
  }));
}

async function uploadPhoto(env, send, id, category, bytes, mime) {
  if (env.CLOUDINARY_CLOUD_NAME !== cloudName || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET || !env.CLOUDINARY_UPLOAD_PRESET) {
    throw httpError(503, 'La cuenta de Cloudinary para el catálogo no está disponible.');
  }
  const folder = 'guerrero/galeria/' + category;
  const publicId = galleryPublicId(category, id);
  const resize = 'c_limit,w_1600,h_1600';
  const params = {
    public_id: publicId, asset_folder: folder, timestamp: Math.floor(Date.now() / 1000), overwrite: false,
    upload_preset: env.CLOUDINARY_UPLOAD_PRESET, transformation: resize + '/f_webp'
  };
  const body = new FormData();
  for (const [name, value] of Object.entries(params)) body.append(name, String(value));
  body.append('signature', sign(params, env.CLOUDINARY_API_SECRET));
  body.append('api_key', env.CLOUDINARY_API_KEY);
  body.append('file', new Blob([bytes], { type: mime }), 'foto.' + mime.split('/')[1]);
  const base = 'https://api.cloudinary.com/v1_1/' + cloudName;
  const response = await send(base + '/image/upload', { method: 'POST', body, signal: AbortSignal.timeout(25000) });
  let image = await response.json().catch(() => ({}));
  if (image.existing === true || (!response.ok && (response.status === 409 || /already exists/i.test(image.error?.message || '')))) {
    // A previous attempt may have finished after the browser lost the response.
    const credentials = Buffer.from(env.CLOUDINARY_API_KEY + ':' + env.CLOUDINARY_API_SECRET).toString('base64');
    const existing = await send(base + '/resources/image/upload/' + encodeURIComponent(publicId), {
      headers: { Authorization: 'Basic ' + credentials }, signal: AbortSignal.timeout(10000)
    });
    image = existing.ok ? await existing.json() : {};
  }
  if (image.public_id !== publicId || image.asset_folder !== folder || !Number.isSafeInteger(image.version) || image.version < 1 || !['webp', 'jpg', 'jpeg', 'png'].includes(image.format)) {
    throw httpError(502, 'Cloudinary no confirmó la foto optimizada.');
  }
  const delivery = image.format === 'webp' ? '' : resize + ',f_webp/';
  return 'https://res.cloudinary.com/' + cloudName + '/image/upload/' + delivery + 'v' + image.version + '/' + publicId + '.webp';
}

async function destroyPhoto(env, send, publicId) {
  if (env.CLOUDINARY_CLOUD_NAME !== cloudName || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw httpError(503, 'La cuenta de Cloudinary para el catálogo no está disponible.');
  }
  const params = { public_id: publicId, timestamp: Math.floor(Date.now() / 1000), invalidate: true };
  const body = new URLSearchParams({ ...params, api_key: env.CLOUDINARY_API_KEY, signature: sign(params, env.CLOUDINARY_API_SECRET) });
  const response = await send(`https://api.cloudinary.com/v1_1/${cloudName}/image/destroy`, {
    method: 'POST', body, signal: AbortSignal.timeout(20000)
  }).catch(() => { throw httpError(502, 'No se pudo confirmar el borrado de la foto. Reintenta.'); });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !['ok', 'not found'].includes(result?.result)) {
    throw httpError(502, 'No se pudo confirmar el borrado de la foto. Reintenta.');
  }
}

function installGalleryAdmin(app, { db, route, env, send }) {
  installGalleryCategoryAdmin(app, { db, route });
  const parseImage = express.raw({ type: Object.keys(formats), limit: maxPhotoMb * 1024 * 1024 });
  app.post('/api/admin/catalog/photos', parseImage, route(async (req, res) => {
    const { category, title: rawTitle } = req.query;
    const key = req.get('Idempotency-Key');
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    const mime = req.get('Content-Type')?.split(';')[0];
    if (!isCategoryId(category) || !title || title.length > 100 || !documentId(key)) {
      throw httpError(400, 'Escribe un título, elige categoría y selecciona una foto.');
    }
    if (!Buffer.isBuffer(req.body) || !formats[mime]?.(req.body)) {
      throw httpError(415, 'Selecciona una imagen JPG, PNG o WebP válida.');
    }
    const hash = value => createHash('sha256').update(value);
    const id = hash(req.user.uid + ':' + key).digest('hex').slice(0, 32);
    const fingerprint = hash(JSON.stringify([category, title])).update(req.body).digest('hex');
    const ref = db.doc('galleryPhotos/' + id);
    const audit = db.doc('adminAudit/catalog_created_' + id);
    const verify = value => {
      if (value.fingerprint !== fingerprint) throw httpError(409, 'La solicitud corresponde a otra foto.');
      return value;
    };
    const existing = await db.runTransaction(async tx => {
      const stored = await tx.get(ref);
      if (stored.exists) return verify(stored.data());
      await requireActiveCategory(db, tx, category);
      tx.create(ref, { fingerprint });
      return null;
    });
    if (deletionRequested(existing)) throw httpError(410, 'Esta foto se eliminó del catálogo.');
    if (existing?.imageUrl) return res.json(toPhoto(id, existing));
    const imageUrl = await uploadPhoto(env, send, id, category, req.body, mime);
    const photo = { category, title, imageUrl, fingerprint, active: true, createdAt: Timestamp.now() };
    const saved = await db.runTransaction(async tx => {
      const current = await tx.get(ref);
      const value = verify(current.data());
      if (deletionRequested(value)) return null;
      if (value.imageUrl) return value;
      tx.update(ref, photo);
      tx.create(audit, { action: 'IMAGE_CREATED', targetId: id, actorId: req.user.uid, actorEmail: req.user.email || '',
        details: { category, name: title }, source: 'ADMIN_PANEL', createdAt: FieldValue.serverTimestamp() });
      return photo;
    });
    if (!saved) {
      await destroyPhoto(env, send, galleryPublicId(category, id));
      throw httpError(410, 'Esta foto se eliminó del catálogo.');
    }
    res.json(toPhoto(id, saved));
  }), (error, req, res, next) => {
    if (error.type !== 'entity.too.large') return next(error);
    res.status(413).json({ success: false, error: `La foto supera el límite de ${maxPhotoMb} MB.` });
  });
  app.post('/api/admin/catalog/photos/retire', route(async (req, res) => {
    const { id } = req.body || {};
    if (!photoId(id)) throw httpError(400, 'Foto inválida.');
    const ref = db.doc('galleryPhotos/' + id);
    const audit = db.doc('adminAudit/catalog_retired_' + id);
    await db.runTransaction(async tx => {
      const photo = await tx.get(ref);
      if (!photo.exists) throw httpError(404, 'No se encontró la foto.');
      if (photo.get('active') !== true) return;
      tx.update(ref, { active: false });
      tx.create(audit, { action: 'IMAGE_RETIRED', targetId: id, actorId: req.user.uid, actorEmail: req.user.email || '',
        details: { category: photo.get('category'), name: photo.get('title') }, source: 'ADMIN_PANEL', createdAt: FieldValue.serverTimestamp() });
    });
    res.json({ success: true });
  }));

  app.post('/api/admin/catalog/photos/category', route(async (req, res) => {
    const { id, category } = req.body || {};
    if (!photoId(id) || !isCategoryId(category)) throw httpError(400, 'Elige una foto y una categoría válidas.');
    const ref = db.doc('galleryPhotos/' + id);
    const audit = db.collection('adminAudit').doc();
    await db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) throw httpError(404, 'No se encontró la foto.');
      const photo = snapshot.data();
      if (photo.active !== true || deletionRequested(photo) || !photo.imageUrl) {
        throw httpError(409, 'La foto no está disponible para cambiar de categoría.');
      }
      storedPhotoPublicId(photo, id);
      if (photo.category === category) return;
      await requireActiveCategory(db, tx, category);
      tx.update(ref, { category });
      tx.create(audit, { action: 'IMAGE_CATEGORY_CHANGED', targetId: id, actorId: req.user.uid,
        actorEmail: req.user.email || '', details: { previousCategory: photo.category, category },
        source: 'ANDROID', createdAt: FieldValue.serverTimestamp() });
    });
    res.json({ id, category });
  }));

  app.post('/api/admin/catalog/photos/delete', route(async (req, res) => {
    const { id } = req.body || {};
    if (!photoId(id)) throw httpError(400, 'Foto inválida.');
    const ref = db.doc('galleryPhotos/' + id);
    const publicId = await db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) throw httpError(404, 'No se encontró la foto.');
      const photo = snapshot.data();
      if (photo.deletedAt) return null;
      if (!isCategoryId(photo.category) || !photo.imageUrl) throw httpError(409, 'La foto no está disponible para eliminar.');
      const verified = storedPhotoPublicId(photo, id);
      if (!photo.deleting) tx.update(ref, { deleting: true });
      return verified;
    });
    if (publicId) {
      await destroyPhoto(env, send, publicId);
      const audit = db.doc('adminAudit/catalog_deleted_' + id);
      await db.runTransaction(async tx => {
        const photo = (await tx.get(ref)).data();
        if (photo.deletedAt) return;
        // Keep the cursor and upload fingerprint so pagination and old retries remain valid.
        tx.set(ref, { createdAt: photo.createdAt, ...(photo.fingerprint && { fingerprint: photo.fingerprint }),
          active: false, deletedAt: FieldValue.serverTimestamp() });
        tx.create(audit, { action: 'IMAGE_DELETED', targetId: id, actorId: req.user.uid, actorEmail: req.user.email || '',
          details: { category: photo.category, name: photo.title }, source: 'ANDROID', createdAt: FieldValue.serverTimestamp() });
      });
    }
    res.json({ success: true });
  }));
}

module.exports = { installPublicGallery, installGalleryAdmin };
