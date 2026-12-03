const crypto = require('node:crypto');
const { FieldPath, FieldValue } = require('firebase-admin/firestore');
const { documentId, httpError } = require('./security');

const DAY_MS = 86400000;
const DAYS = [6, 7, 8, 11];
const MESSAGES = {
  6: { title: '¿Renovamos el flow? ✂️', body: 'Tu corte todavía tiene flow… ¿le damos mantenimiento?' },
  7: { title: 'Reporte del degradado 🌱', body: 'Ese degradado ya está intentando convertirse en bosque. Tu barbero puede ayudar.' },
  8: { title: 'Tu silla te extraña 💈', body: 'Tu silla sigue aquí. El corte no se va a retocar solo 😏' },
  11: { title: 'Último mensaje, lo prometo 🥲', body: 'Ya veo que me cambiaste por otro barbero… aquí te guardamos la silla.' }
};
// Calendar days in El Salvador. Delivery window avoids nighttime and never catches up old stages.
const localDay = ms => Math.floor((ms - 6 * 3600000) / DAY_MS);
function stageFor(cutAt, now) {
  const day = localDay(now) - localDay(cutAt);
  const hour = new Date(now - 6 * 3600000).getUTCHours();
  return cutAt > 0 && cutAt <= now && DAYS.includes(day) && hour >= 10 && hour < 19 ? day : null;
}
const eventKey = (cutId, day) => crypto.createHash('sha256').update(`${cutId}:${day}`).digest('hex');
const timestampMs = value => value?.toMillis?.() || 0;

/** Confirmed loyalty events are the source of truth; client dates never start campaigns. */
async function latestCut(reader, db, uid) {
  const account = await reader.get(db.doc(`loyaltyAccounts/${uid}`));
  if (!account.exists) return null;
  const ids = [...new Set([account.data().lastTransactionId, account.data().lastRedemptionId].filter(documentId))];
  const candidates = [];
  async function eligible(event) {
    if (!event.exists || !['EARN', 'REWARD_REDEEMED'].includes(event.data().type)) return null;
    const id = event.id;
    const data = event.data();
    if (data.clientId !== uid) return null;
    if (data.type === 'EARN') {
      const correction = await reader.get(db.doc(`loyaltyAccounts/${uid}/transactions/adjust_${id}`));
      if (correction.exists || data.correctedByTransactionId) return null;
      if (data.serviceId) {
        const service = await reader.get(db.doc(`services/${data.serviceId}`));
        // Existing loyalty services count as cuts; explicitly opt out non-haircut services.
        if (service.exists && service.data().countsAsHaircut === false) return null;
      }
    }
    const at = timestampMs(data.createdAt);
    return at > 0 ? { id, at } : null;
  }
  let needsHistory = false;
  for (const id of ids) {
    const event = await reader.get(db.doc(`loyaltyAccounts/${uid}/transactions/${id}`));
    const cut = await eligible(event);
    if (cut) candidates.push(cut); else needsHistory = true;
  }
  if (needsHistory) {
    // A cancelled visit or beard-only service must not erase the previous haircut campaign.
    const history = await reader.get(db.collection(`loyaltyAccounts/${uid}/transactions`).orderBy('createdAt', 'desc').limit(30));
    for (const event of history.docs) {
      const cut = await eligible(event);
      if (cut) { candidates.push(cut); break; }
    }
  }
  return candidates.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))[0] || null;
}

async function updatePreferences(db, uid, body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Preferencia inválida.');
  if (!documentId(body.installationId)) throw httpError(400, 'Dispositivo inválido.');
  if (!['pause', 'enable', 'sync', 'detach'].includes(body.action)) throw httpError(400, 'Preferencia inválida.');
  if (['enable', 'sync'].includes(body.action) && (typeof body.token !== 'string' || body.token.length < 20 || body.token.length > 4096 || /\s/.test(body.token))) throw httpError(400, 'No se pudo registrar el dispositivo.');
  const ref = db.doc(`cutReminders/${uid}`);
  return db.runTransaction(async tx => {
    const snapshot = await tx.get(ref);
    const before = snapshot.data() || {};
    let update = { updatedAt: FieldValue.serverTimestamp() };
    if (body.action === 'pause') update.paused = true;
    if (body.action === 'enable') Object.assign(update, { paused: false, token: body.token, installationId: body.installationId, enabledAt: now, revision: crypto.randomUUID() });
    if (body.action === 'sync') {
      if (!snapshot.exists || before.paused !== false || before.installationId !== body.installationId) return { paused: before.paused !== false, primary: false };
      update.token = body.token;
    }
    if (body.action === 'detach') {
      if (before.installationId !== body.installationId) return { paused: before.paused !== false, primary: false };
      Object.assign(update, { token: FieldValue.delete(), installationId: FieldValue.delete() });
    }
    tx.set(ref, update, { merge: true });
    return { paused: update.paused ?? before.paused !== false, primary: body.action === 'enable' || before.installationId === body.installationId };
  });
}

async function claimReminder(db, uid, now) {
  const ref = db.doc(`cutReminders/${uid}`);
  return db.runTransaction(async tx => {
    const [preferences, user] = await Promise.all([tx.get(ref), tx.get(db.doc(`users/${uid}`))]);
    const p = preferences.data();
    if (!p || p.paused !== false || !p.token || !p.installationId || !user.exists || String(user.data().status || 'ACTIVE').toUpperCase() !== 'ACTIVE' || String(user.data().role).toLowerCase() !== 'client') return null;
    const cut = await latestCut(tx, db, uid);
    const day = cut && stageFor(cut.at, now);
    if (!day) return null;
    const key = eventKey(cut.id, day);
    const delivery = ref.collection('deliveries').doc(key);
    const previous = await tx.get(delivery);
    if (previous.exists) return null;
    // Claim before sending: an uncertain FCM result must never trigger repeated promotional sends.
    tx.create(delivery, { cutId: cut.id, day, at: now, revision: p.revision, installationId: p.installationId, status: 'CLAIMED' });
    return { uid, token: p.token, installationId: p.installationId, revision: p.revision, cutId: cut.id, day, key, at: now };
  });
}

async function validateReminder(db, uid, body, now = Date.now()) {
  if (!body || !documentId(body.installationId) || typeof body.key !== 'string' || !/^[a-f0-9]{64}$/.test(body.key)) return { valid: false };
  return db.runTransaction(async tx => {
    const [preferences, user, delivery] = await Promise.all([
      tx.get(db.doc(`cutReminders/${uid}`)), tx.get(db.doc(`users/${uid}`)),
      tx.get(db.doc(`cutReminders/${uid}/deliveries/${body.key}`))
    ]);
    const p = preferences.data(), d = delivery.data();
    if (!p || p.paused !== false || p.installationId !== body.installationId || !d || d.installationId !== p.installationId || d.revision !== p.revision || !user.exists || String(user.data().status || 'ACTIVE').toUpperCase() !== 'ACTIVE' || String(user.data().role).toLowerCase() !== 'client' || now - d.at > 4 * 3600000 || now < d.at) return { valid: false };
    const cut = await latestCut(tx, db, uid);
    if (!cut || cut.id !== d.cutId || stageFor(cut.at, now) !== d.day) return { valid: false };
    return { valid: true, ...MESSAGES[d.day], cutId: cut.id, cutAt: cut.at, day: d.day };
  });
}

async function sendReminder(db, messaging, uid, now = Date.now()) {
  const claim = await claimReminder(db, uid, now);
  if (!claim) return false;
  const ref = db.doc(`cutReminders/${uid}/deliveries/${claim.key}`);
  if (!(await validateReminder(db, uid, claim, now)).valid) {
    await ref.update({ status: 'CANCELLED' }); return false;
  }
  try {
    await messaging.send({ token: claim.token, data: { type: 'haircut_reminder', uid, installationId: claim.installationId, key: claim.key }, android: { priority: 'high', ttl: 4 * 3600000, collapseKey: 'haircut_reminder' } });
    await ref.update({ status: 'SENT' });
    return true;
  } catch (error) {
    await ref.update({ status: 'FAILED', code: String(error.code || 'unknown').slice(0, 100) });
    if (['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(error.code)) {
      await db.runTransaction(async tx => {
        const config = db.doc(`cutReminders/${uid}`);
        const current = await tx.get(config);
        if (current.data()?.token === claim.token) tx.update(config, { token: FieldValue.delete() });
      });
      return false;
    }
    throw error;
  }
}

async function runReminders(db, messaging, now = Date.now()) {
  let cursor, sent = 0, checked = 0, failures = 0;
  do {
    let query = db.collection('cutReminders').orderBy(FieldPath.documentId()).limit(100);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      checked++;
      if (doc.data().paused !== false || !doc.data().token) continue;
      try { if (await sendReminder(db, messaging, doc.id, now)) sent++; }
      catch { failures++; } // Continue the batch; report an aggregate failure without tokens or profiles.
    }
    cursor = page.size === 100 ? page.docs.at(-1) : null;
  } while (cursor);
  return { checked, sent, failures };
}
module.exports = { DAYS, MESSAGES, localDay, stageFor, latestCut, updatePreferences, claimReminder, validateReminder, sendReminder, runReminders };
