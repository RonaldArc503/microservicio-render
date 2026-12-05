const crypto = require('node:crypto');
const { FieldValue, Timestamp } = require('firebase-admin/firestore');

const HAIRCUTS_PER_WEEK = 3;
const HAIRCUT_LIMIT_MESSAGE = 'Alcanzaste el máximo de 3 fotos por semana.';
function httpError(status, message) { return Object.assign(new Error(message), { status }); }
function documentId(v) { return typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v); }
// Monday 00:00 in El Salvador, independently of device/server timezone.
function weekKey(now = Date.now()) { return String(Math.floor((now - 367200000) / 604800000)); }
function weekStart(now = Date.now()) { return Number(weekKey(now)) * 604800000 + 367200000; }
function sign(params, secret) { return crypto.createHash('sha1').update(Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('&') + secret).digest('hex'); }
function validReceipt(publicId, version, signature, secret) {
  return Number.isSafeInteger(version) && version > 0 && /^[a-f0-9]{40}$/.test(signature || '') && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(sign({ public_id: publicId, version }, secret)));
}
function cloudPublicId(url, cloud) {
  let u; try { u = new URL(url); } catch { throw httpError(400, 'Imagen inválida.'); }
  const prefix = `/${cloud}/image/upload/`;
  if (u.protocol !== 'https:' || u.hostname !== 'res.cloudinary.com' || u.username || u.password || u.port || !u.pathname.startsWith(prefix)) throw httpError(400, 'La imagen no pertenece a esta barbería.');
  const parts = u.pathname.slice(prefix.length).split('/');
  const version = parts.findIndex(p => /^v\d+$/.test(p));
  const id = (version >= 0 ? parts.slice(version + 1) : parts.filter(p => !p.includes(','))).join('/').replace(/\.[^.\/]+$/, '');
  if (!id || id.includes('..') || id.includes('%')) throw httpError(400, 'Imagen inválida.');
  return id;
}
function authentication({ auth, db, appCheck, requireAppCheck = false }) {
  return async (req, res, next) => {
    try {
      const match = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
      if (!match) throw httpError(401, 'Inicia sesión para continuar.');
      let decoded;
      try { decoded = await auth.verifyIdToken(match[1], true); } catch { throw httpError(401, 'La sesión expiró. Inicia sesión nuevamente.'); }
      const user = await db.doc(`users/${decoded.uid}`).get();
      if (!user.exists || String(user.data().status || 'ACTIVE').toUpperCase() !== 'ACTIVE') throw httpError(403, 'Esta cuenta no está activa.');
      const attestation = req.headers['x-firebase-appcheck'];
      if (requireAppCheck && !attestation) throw httpError(401, 'No se pudo verificar la aplicación.');
      if (attestation) { try { await appCheck.verifyToken(attestation); } catch { throw httpError(401, 'No se pudo verificar la aplicación.'); } }
      const profile = user.data();
      req.user = { uid: decoded.uid, email: decoded.email || '', role: String(profile.role || 'client').toLowerCase(),
        name: typeof profile.name === 'string' ? profile.name.slice(0, 100) : '' };
      next();
    } catch (e) { next(e); }
  };
}
function weeklyHaircuts(db, uid, now) {
  return db.collection(`users/${uid}/haircuts`)
    .where('createdAt', '>=', Timestamp.fromMillis(weekStart(now)))
    .where('createdAt', '<', Timestamp.fromMillis(weekStart(now) + 604800000))
    .limit(HAIRCUTS_PER_WEEK);
}

async function reserveUpload(db, uid, purpose, cloudName, uploadId) {
  const now = Date.now();
  const isHaircut = purpose === 'haircut';
  const day = Math.floor((now - 21600000) / 86400000);
  const limits = db.doc(`users/${uid}/mediaLimits/${isHaircut ? `week-${weekKey(now)}` : `day-${day}`}`);
  const session = db.doc(`users/${uid}/mediaUploads/${uploadId}`);
  const signatureBudget = db.doc(`users/${uid}/mediaLimits/signatures-${day}`);
  return db.runTransaction(async tx => {
    const [previous, budget, capacity] = await Promise.all([
      tx.get(session),
      tx.get(signatureBudget),
      isHaircut ? tx.get(weeklyHaircuts(db, uid, now)) : tx.get(limits)
    ]);
    if (previous.exists) {
      if (previous.data().purpose !== purpose || previous.data().expiresAt.toMillis() < now || previous.data().consumed) throw httpError(409, 'Esta subida ya no está disponible.');
      return previous.data();
    }
    if ((budget.data()?.count || 0) >= 24) throw httpError(429, 'Alcanzaste el límite de intentos de subida de hoy.');
    if (isHaircut && capacity.size >= HAIRCUTS_PER_WEEK) throw httpError(429, HAIRCUT_LIMIT_MESSAGE);
    if (!isHaircut && (capacity.data()?.committed || 0) >= 20) throw httpError(429, 'Alcanzaste el límite de subidas de hoy.');
    const expiresAt = Timestamp.fromMillis(now + 10 * 60 * 1000);
    const upload = { purpose, publicId: `guerrero/users/${uid}/${purpose}/${uploadId}`, cloudName, limitsPath: limits.path, expiresAt, consumed: false, createdAt: FieldValue.serverTimestamp() };
    if (!isHaircut) tx.set(limits, { committed: (capacity.data()?.committed || 0) + 1, reservations: {}, updatedAt: FieldValue.serverTimestamp() });
    tx.create(session, upload);
    tx.set(signatureBudget, { count: (budget.data()?.count || 0) + 1, updatedAt: FieldValue.serverTimestamp() });
    return upload;
  });
}
async function saveHaircut(db, uid, body, cloudName, secret) {
  const { uploadId, publicId, version, signature } = body;
  if (!documentId(uploadId) || typeof publicId !== 'string' || !validReceipt(publicId, version, signature, secret)) throw httpError(400, 'No se pudo verificar la fotografía subida.');
  const session = db.doc(`users/${uid}/mediaUploads/${uploadId}`);
  const photo = db.doc(`users/${uid}/haircuts/${uploadId}`);
  return db.runTransaction(async tx => {
    const [upload, existing] = await Promise.all([tx.get(session), tx.get(photo)]);
    if (!upload.exists || upload.data().purpose !== 'haircut' || upload.data().publicId !== publicId || upload.data().cloudName !== cloudName) throw httpError(403, 'La fotografía no pertenece a esta cuenta.');
    if (existing.exists) return { id: photo.id, imageUrl: existing.data().imageUrl, createdAt: existing.data().createdAt.toMillis() };
    const now = Date.now();
    const details = upload.data();
    if (details.consumed || details.expiresAt.toMillis() < now) throw httpError(409, 'La autorización de subida expiró. Intenta nuevamente.');
    // Concurrent saves contend on this document, even when the weekly query finds no photos.
    const week = db.doc(`users/${uid}/mediaLimits/week-${weekKey(now)}`);
    const [, photos] = await Promise.all([tx.get(week), tx.get(weeklyHaircuts(db, uid, now))]);
    if (photos.size >= HAIRCUTS_PER_WEEK) throw httpError(429, HAIRCUT_LIMIT_MESSAGE);
    const imageUrl = `https://res.cloudinary.com/${cloudName}/image/upload/v${version}/${publicId}.jpg`;
    tx.create(photo, { imageUrl, publicId, createdAt: Timestamp.fromMillis(now) });
    tx.update(session, { consumed: true });
    tx.set(week, { updatedAt: FieldValue.serverTimestamp() });
    return { id: photo.id, imageUrl, createdAt: now };
  });
}
async function reserveGeneration(db, uid, requestId, fingerprint, dailyLimit = 5) {
  const ref = db.doc(`users/${uid}/aiJobs/${requestId}`);
  const quota = db.doc(`users/${uid}/aiLimits/${Math.floor((Date.now() - 21600000) / 86400000)}`);
  return db.runTransaction(async tx => {
    const [job, limit] = await Promise.all([tx.get(ref), tx.get(quota)]);
    if (job.exists) {
      if (job.data().fingerprint !== fingerprint) throw httpError(409, 'El identificador ya pertenece a otra solicitud.');
      if (job.data().status === 'DONE') return { cached: job.data().result, ref };
      throw httpError(409, 'Esta solicitud ya fue recibida.');
    }
    if ((limit.data()?.count || 0) >= dailyLimit) throw httpError(429, 'Alcanzaste el límite de pruebas con IA de hoy.');
    tx.set(quota, { count: (limit.data()?.count || 0) + 1, updatedAt: FieldValue.serverTimestamp() });
    tx.create(ref, { fingerprint, status: 'PROCESSING', createdAt: FieldValue.serverTimestamp() });
    return { ref };
  });
}
module.exports = { HAIRCUTS_PER_WEEK, authentication, documentId, httpError, sign, validReceipt, cloudPublicId, reserveUpload, saveHaircut, reserveGeneration, weekKey, weekStart };
