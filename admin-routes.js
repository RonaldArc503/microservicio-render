const { FieldValue, FieldPath, Timestamp } = require('firebase-admin/firestore');
const { documentId, httpError } = require('./security');
const { installGalleryAdmin } = require('./gallery-catalog');

function installAdminRoutes(app, { db, authenticate, route, env, send }) {
  app.use('/api/admin', authenticate, (req, res, next) => {
    if (req.user.role === 'admin') return next();
    next(httpError(403, 'Solo los administradores pueden realizar esta operación.'));
  });
  app.post(['/api/admin/gallery/sign', '/api/admin/gallery/save', '/api/admin/gallery/retire'], (_, res) => {
    res.status(410).json({ error: 'La galería existente está en modo de solo lectura.' });
  });
  installGalleryAdmin(app, { db, route, env, send });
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
