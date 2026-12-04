const crypto = require('node:crypto');
const { FieldValue, FieldPath, Timestamp } = require('firebase-admin/firestore');
const { documentId, httpError, sign, validReceipt } = require('./security');

const categories = new Set(['hombre', 'mis_cortes', 'mujer', 'ninos', 'destacados_mundial', 'rayas', 'mundial', 'antes_despues']);
const photoId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(value);

function galleryRequest(body, uid, secret) {
  const { category, id, operationId } = body || {};
  if (!categories.has(category) || !photoId(id) || !documentId(operationId)) {
    throw httpError(400, 'La categoría o el identificador de la foto no son válidos.');
  }
  const key = crypto.createHmac('sha256', secret)
    .update(JSON.stringify([uid, category, id, operationId])).digest('hex');
  return { path: `photos/${category}/${id}`, publicId: `guerrero/gallery/${category}/${id}/${key}`, key };
}

function installAdminRoutes(app, { db, getGallery, env, authenticate, route }) {
  app.use('/api/admin', authenticate, (req, res, next) => {
    if (req.user.role === 'admin') return next();
    next(httpError(403, 'Solo los administradores pueden realizar esta operación.'));
  });
  const secret = env.CLOUDINARY_API_SECRET;
  const cloudName = env.CLOUDINARY_CLOUD_NAME;
  const apiKey = env.CLOUDINARY_API_KEY;
  const preset = env.CLOUDINARY_GALLERY_UPLOAD_PRESET;
  function galleryServices() {
    if (!cloudName || !secret || !apiKey || !preset) {
      throw httpError(503, 'La publicación de fotos aún no está configurada.');
    }
    return getGallery();
  }
  app.post('/api/admin/gallery/sign', route(async (req, res) => {
    galleryServices();
    const { publicId } = galleryRequest(req.body, req.user.uid, secret);
    const params = { public_id: publicId, timestamp: Math.floor(Date.now() / 1000), overwrite: false, upload_preset: preset };
    res.json({ cloudName, apiKey, params, signature: sign(params, secret) });
  }));
  const saveGallery = retire => route(async (req, res) => {
    const gallery = galleryServices();
    const { path, publicId, key } = galleryRequest(req.body, req.user.uid, secret);
    const { id, category, create, expectedUpdatedAt, upload, title, description, active } = req.body;
    if (expectedUpdatedAt !== null && !Number.isSafeInteger(expectedUpdatedAt)) {
      throw httpError(400, 'Actualiza la galería antes de volver a guardar.');
    }
    let media = {};
    if (!retire) {
      if (typeof create !== 'boolean' || typeof active !== 'boolean' || typeof title !== 'string' || title.length > 100
        || typeof description !== 'string' || description.length > 500 || (create && !upload)) {
        throw httpError(400, 'Completa los datos de la foto.');
      }
      if (upload) {
        if (upload.publicId !== publicId || !validReceipt(publicId, upload.version, upload.signature, secret)) {
          throw httpError(400, 'No se pudo confirmar el archivo subido.');
        }
        const imageUrl = `https://res.cloudinary.com/${cloudName}/image/upload/v${upload.version}/${publicId}.jpg`;
        media = { imageUrl, imageUrls: [imageUrl], publicIds: [publicId] };
      }
    }
    const action = retire ? 'IMAGE_RETIRED' : create ? 'IMAGE_CREATED' : 'IMAGE_UPDATED';
    const now = Date.now();
    const result = await gallery.ref(path).transaction(current => {
      if (current?.lastAdminOperationId === key) return current;
      // A null local snapshot is also used before the server returns an existing value.
      if (!current && !create) return null;
      if (current && (create || current.deletedAt || (current.updatedAt ?? null) !== expectedUpdatedAt)) return;
      const changed = { updatedAt: Math.max(now, Number(current?.updatedAt ?? 0) + 1), lastAdminOperationId: key };
      if (retire) return { ...current, active: false, deletedAt: now, deleteStatus: 'PENDING_CLOUDINARY_DELETE', ...changed };
      return { ...current, ...media, title: title.trim(), description: description.trim(), category, active,
        createdAt: current?.createdAt ?? now, ...changed };
    });
    if (!result.committed || result.snapshot.val()?.lastAdminOperationId !== key) {
      throw httpError(409, 'La foto cambió o ya se retiró. Actualiza la galería e inténtalo nuevamente.');
    }
    let auditPending = false;
    try {
      await db.doc(`adminAudit/gallery_${key}`).create({
        action, targetId: id, actorId: req.user.uid, actorEmail: req.user.email || '',
        details: { category }, source: 'ADMIN_PANEL', createdAt: FieldValue.serverTimestamp()
      });
    } catch (error) { auditPending = error.code !== 6 && error.code !== 'already-exists'; }
    res.json({ success: true, auditPending });
  });
  app.post('/api/admin/gallery/save', saveGallery(false));
  app.post('/api/admin/gallery/retire', saveGallery(true));
  const movementTypes = new Set(['EARN', 'REWARD_UNLOCKED', 'REWARD_REDEEMED', 'ADMIN_ADJUSTMENT']);
  const millis = date => date?.toMillis?.() ?? null;
  function cursorQuery(query, cursor, prefix) {
    query = query.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc');
    if (!cursor) return query;
    const pieces = typeof cursor.path === 'string' ? cursor.path.split('/') : [];
    let valid = false;
    if (prefix === 'wall_posts') valid = pieces.length === 2 && pieces[0] === prefix && documentId(pieces[1]);
    else valid = pieces.length >= 2 && pieces.length % 2 === 0 && pieces.at(-2) === 'transactions' && pieces.every(documentId);
    if (!valid || !Number.isSafeInteger(cursor.seconds) || cursor.seconds < 0 || cursor.seconds > 253402300799 ||
      !Number.isInteger(cursor.nanos) || cursor.nanos < 0 || cursor.nanos > 999999999) throw httpError(400, 'Página inválida.');
    return query.startAfter(new Timestamp(cursor.seconds, cursor.nanos), db.doc(cursor.path));
  }
  async function listed(query, size, toRow) {
    const snapshot = await query.limit(size + 1).get();
    const page = snapshot.docs.slice(0, size);
    const last = page.at(-1);
    const time = last?.get('createdAt');
    return {
      rows: page.map(doc => toRow(doc, doc.data())).filter(Boolean),
      next: snapshot.size > size && time ? { path: last.ref.path, seconds: time.seconds, nanos: time.nanoseconds } : null
    };
  }
  app.post('/api/admin/loyalty/movements', route(async (req, res) => {
    const { type, cursor, recent } = req.body || {};
    if (type && !movementTypes.has(type)) throw httpError(400, 'Tipo de movimiento inválido.');
    let query = db.collectionGroup('transactions').select('type', 'clientId', 'clientName', 'serviceName', 'barberName', 'createdAt');
    if (type) query = query.where('type', '==', type);
    const page = await listed(cursorQuery(query, cursor, 'transactions'), recent === true ? 8 : 25, (doc, value) => {
      const pieces = doc.ref.path.split('/');
      if (pieces.length !== 4 || pieces[0] !== 'loyaltyAccounts' || !movementTypes.has(value.type)) return null;
      return { id: doc.id, type: value.type, clientId: pieces[1], clientName: value.clientName, serviceName: value.serviceName,
        barberName: value.barberName, createdAt: millis(value.createdAt) };
    });
    res.json(page);
  }));
  app.post('/api/admin/wall/list', route(async (req, res) => {
    const page = await listed(cursorQuery(db.collection('wall_posts'), req.body?.cursor, 'wall_posts'), 25, (doc, value) => ({
      id: doc.id, userId: value.userId, userName: value.userName, imageUrl: value.imageUrl, createdAt: millis(value.createdAt)
    }));
    res.json(page);
  }));
  app.post('/api/admin/wall/retire', route(async (req, res) => {
    const { id, reason, createdAt } = req.body || {};
    if (!documentId(id) || typeof reason !== 'string' || !reason.trim() || reason.length > 240 || !Number.isSafeInteger(createdAt)) {
      throw httpError(400, 'Selecciona una publicación y escribe el motivo.');
    }
    const ref = db.doc('wall_posts/' + id);
    const audit = db.collection('adminAudit').doc();
    await db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists) return;
      const post = snapshot.data();
      if (millis(post.createdAt) !== createdAt) throw httpError(409, 'La publicación cambió. Actualiza el Muro.');
      tx.delete(ref);
      tx.create(audit, { action: 'WALL_POST_REMOVED', targetId: id, actorId: req.user.uid, actorEmail: req.user.email || '',
        details: { userId: post.userId, reason: reason.trim() }, source: 'ADMIN_PANEL', createdAt: FieldValue.serverTimestamp() });
    });
    res.json({ success: true });
  }));
  app.post('/api/admin/reminders/status', route(async (req, res) => {
    const { clientId } = req.body || {};
    if (!documentId(clientId)) throw httpError(400, 'Selecciona un cliente válido.');
    const snapshot = await db.doc(`cutReminders/${clientId}`).get();
    const preference = snapshot.data();
    res.json({ configured: snapshot.exists, active: preference?.paused === false && Boolean(preference.token),
      updatedAt: millis(preference?.updatedAt) });
  }));
}

module.exports = { installAdminRoutes };
