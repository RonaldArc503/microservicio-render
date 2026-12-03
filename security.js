const crypto = require('node:crypto');
const { FieldValue, Timestamp } = require('firebase-admin/firestore');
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
      req.user = { uid: decoded.uid, role: String(user.data().role || 'client').toLowerCase() };
      next();
    } catch (e) { next(e); }
  };
}
async function reserveUpload(db, uid, purpose, cloudName, uploadId) {
  const now = Date.now();
  const limits = db.doc(`users/${uid}/mediaLimits/${purpose === 'haircut' ? `week-${weekKey(now)}` : `day-${Math.floor((now - 21600000) / 86400000)}`}`);
  const session = db.doc(`users/${uid}/mediaUploads/${uploadId}`);
  const signatureBudget = db.doc(`users/${uid}/mediaLimits/signatures-${Math.floor((now - 21600000) / 86400000)}`);
  return db.runTransaction(async tx => {
    const [snapshot, previous, budget] = await Promise.all([tx.get(limits), tx.get(session), tx.get(signatureBudget)]);
    if (previous.exists) {
      if (previous.data().purpose !== purpose || previous.data().expiresAt.toMillis() < now || previous.data().consumed) throw httpError(409, 'Esta subida ya no está disponible.');
      return previous.data();
    }
    if ((budget.data()?.count || 0) >= 24) throw httpError(429, 'Alcanzaste el límite de intentos de subida de hoy.');
    // Seed the first ledger from real photos, including those created by old APKs.
    const legacy = !snapshot.exists && purpose === 'haircut' ? await tx.get(db.collection(`users/${uid}/haircuts`).where('createdAt', '>=', Timestamp.fromMillis(weekStart(now))).limit(5)) : null;
    const data = snapshot.data() || { committed: legacy?.size || 0, reservations: {} };
    const reservations = Object.fromEntries(Object.entries(data.reservations || {}).filter(([, expires]) => expires > now));
    if ((data.committed || 0) + Object.keys(reservations).length >= (purpose === 'haircut' ? 4 : 20)) throw httpError(429, purpose === 'haircut' ? 'Alcanzaste el máximo de 4 fotos por semana.' : 'Alcanzaste el límite de subidas de hoy.');
    const expiresAt = Timestamp.fromMillis(now + 10 * 60 * 1000);
    const upload = { purpose, publicId: `guerrero/users/${uid}/${purpose}/${uploadId}`, cloudName, limitsPath: limits.path, expiresAt, consumed: false, createdAt: FieldValue.serverTimestamp() };
    reservations[uploadId] = expiresAt.toMillis();
    tx.set(limits, { committed: (data.committed || 0) + (purpose === 'tryon' ? 1 : 0), reservations: purpose === 'haircut' ? reservations : {}, updatedAt: FieldValue.serverTimestamp() });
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
    const details = upload.data();
    if (details.consumed || details.expiresAt.toMillis() < Date.now()) throw httpError(409, 'La autorización de subida expiró. Intenta nuevamente.');
    const ledgerRef = db.doc(details.limitsPath);
    const ledger = await tx.get(ledgerRef);
    const reservations = { ...ledger.data()?.reservations };
    if (!reservations[uploadId]) throw httpError(409, 'La autorización ya no está disponible.');
    delete reservations[uploadId];
    const imageUrl = `https://res.cloudinary.com/${cloudName}/image/upload/v${version}/${publicId}.jpg`;
    tx.create(photo, { imageUrl, publicId, createdAt: FieldValue.serverTimestamp() });
    tx.update(session, { consumed: true });
    tx.update(ledgerRef, { committed: (ledger.data().committed || 0) + 1, reservations, updatedAt: FieldValue.serverTimestamp() });
    return { id: photo.id, imageUrl, createdAt: Date.now() };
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
module.exports = { authentication, documentId, httpError, sign, validReceipt, cloudPublicId, reserveUpload, saveHaircut, reserveGeneration, weekKey, weekStart };
