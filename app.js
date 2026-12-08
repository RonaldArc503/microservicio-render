const crypto = require('node:crypto');
const express = require('express');
const cors = require('cors');
const { fal } = require('@fal-ai/client');
const { initializeApp, getApps, cert, applicationDefault } = require('firebase-admin/app');
const { FieldPath, getFirestore } = require('firebase-admin/firestore');
const { installAdminRoutes } = require('./admin-routes');
const { installPublicGallery } = require('./gallery-catalog');
const { installGames } = require('./games');
const { getAuth } = require('firebase-admin/auth');
const { getAppCheck } = require('firebase-admin/app-check');
const { HAIRCUTS, ALIASES, getHaircutPrompt, getHaircutsList } = require('./haircuts');
const { resolveMaskUrl } = require('./maskHelper');
const { HAIRCUTS_PER_WEEK, authentication, documentId, httpError, sign, cloudPublicId, reserveUpload, saveHaircut, reserveGeneration } = require('./security');
const { updatePreferences, validateReminder } = require('./reminders');

function createApp(deps = {}) {
  const env = deps.env || process.env;
  if (!deps.db && !getApps().length) {
    let credential;
    try { credential = env.FIREBASE_SERVICE_ACCOUNT ? cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) : applicationDefault(); }
    catch { throw new Error('Invalid Firebase server credentials.'); }
    initializeApp({ projectId: env.FIREBASE_PROJECT_ID || 'guerreroba', credential });
  }
  const db = deps.db || getFirestore();
  const ai = deps.ai || fal;
  const app = express();
  const cloudName = env.CLOUDINARY_CLOUD_NAME;
  const secret = env.CLOUDINARY_API_SECRET;
  const maxActive = Math.max(1, Math.min(20, Number(env.MAX_ACTIVE_GENERATIONS) || 4));
  let active = 0;
  const origins = new Set(['https://guerreroba-admin.web.app', 'https://guerreroba-admin.firebaseapp.com', ...(env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim())]);
  app.disable('x-powered-by');
  // Public catalogs and game configurations can be read by any origin.
  app.get(['/api/services', '/api/games/participacion', '/api/games/ruleta', '/api/games/ruleta/lista', '/api/games/sorteos'], cors());
  app.use(cors({ origin: (origin, cb) => cb(null, !origin || origins.has(origin)), methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization', 'X-Firebase-AppCheck', 'Idempotency-Key'] }));
  app.use(express.json({ limit: '16kb' }));
  app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const route = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const mediaConfigured = () => { if (!cloudName || !secret || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_UPLOAD_PRESET) throw httpError(503, 'El servicio de fotografías no está disponible.'); };
  app.get('/', (req, res) => res.json({ service: 'Guerrero Barber Shop', version: '1.1.0', status: 'running' }));
  app.get('/health', (req, res) => res.json({ status: 'ok', haircutsPerWeek: HAIRCUTS_PER_WEEK }));
  app.get('/api/cortes', (req, res) => res.json({ success: true, total: getHaircutsList().length, cortes: getHaircutsList() }));
  app.get('/api/services', route(async (req, res) => {
    const snapshot = await db.collection('services').where('active', '==', true)
      .select('name', 'description', 'price', 'durationMinutes', 'category').get();
    const services = snapshot.docs.flatMap(doc => {
      const { name, description, price, durationMinutes, category } = doc.data();
      if (typeof name !== 'string' || !name.trim() || !Number.isFinite(price) || price < 0) return [];
      const service = {
        id: doc.id, name: name.trim(), price,
        description: typeof description === 'string' ? description.trim() : '',
        durationMinutes: Number.isInteger(durationMinutes) && durationMinutes > 0 ? durationMinutes : 0
      };
      if (['cortes', 'barba_rostro', 'tratamientos', 'otros'].includes(category)) service.category = category;
      return [service];
    });
    res.json({ services });
  }));
  const authorize = requireAppCheck => deps.authenticate || authentication({ auth: getAuth(), db, appCheck: getAppCheck(), requireAppCheck });
  installPublicGallery(app, { db, route });
  installAdminRoutes(app, { db, authenticate: authorize(false), route, env, send: deps.fetch || fetch });
  installGames(app, { db, authenticate: authorize(false), route });
  app.use('/api', authorize(env.REQUIRE_APP_CHECK === 'true'));
  const clientRoles = ['client', 'CLIENT', 'Client'];
  app.post('/api/expedientes/clients', route(async (req, res) => {
    if (!['barber', 'admin'].includes(req.user.role)) throw httpError(403, 'No tienes acceso a Expedientes.');
    const { after } = req.body || {};
    if (after !== undefined && !documentId(after)) throw httpError(400, 'Página inválida.');
    const pageSize = 200;
    let query = db.collection('users').where('role', 'in', clientRoles)
      .orderBy(FieldPath.documentId()).select('name');
    if (after !== undefined) query = query.startAfter(after);
    const snapshot = await query.limit(pageSize + 1).get();
    const page = snapshot.docs.slice(0, pageSize);
    res.json({
      clients: page.map(doc => {
        const name = doc.get('name');
        return { id: doc.id, name: typeof name === 'string' ? name : '' };
      }),
      next: snapshot.size > pageSize ? page.at(-1).id : null,
      canDelete: req.user.role === 'admin'
    });
  }));
  app.post('/api/reminders/preferences', route(async (req, res) => {
    if (req.body?.action === 'enable' && req.user.role !== 'client') throw httpError(403, 'Los recordatorios de corte están disponibles para clientes.');
    res.json(await updatePreferences(db, req.user.uid, req.body));
  }));
  app.post('/api/reminders/validate', route(async (req, res) => {
    res.json(await validateReminder(db, req.user.uid, req.body));
  }));
  app.post('/api/media/upload-signature', route(async (req, res) => {
    const { purpose, uploadId } = req.body;
    if (purpose === 'haircut' && req.user.role !== 'client') throw httpError(403, 'Solo los clientes pueden registrar cortes.');
    mediaConfigured();
    if (!['haircut', 'tryon'].includes(purpose) || !documentId(uploadId)) throw httpError(400, 'Solicitud de subida inválida.');
    const upload = await reserveUpload(db, req.user.uid, purpose, cloudName, uploadId);
    const params = { public_id: upload.publicId, timestamp: Math.floor(Date.now() / 1000), overwrite: false, upload_preset: env.CLOUDINARY_UPLOAD_PRESET };
    res.json({ cloudName, apiKey: env.CLOUDINARY_API_KEY, params, signature: sign(params, secret), uploadId });
  }));
  app.post('/api/haircuts', route(async (req, res) => {
    if (req.user.role !== 'client') throw httpError(403, 'Solo los clientes pueden registrar cortes.');
    mediaConfigured(); res.json(await saveHaircut(db, req.user.uid, req.body, cloudName, secret));
  }));
  app.post('/api/haircuts/delete', route(async (req, res) => {
    const { clientId, haircutId } = req.body || {};
    const fromRecords = clientId !== undefined;
    if (req.user.role !== (fromRecords ? 'admin' : 'client')) {
      throw httpError(403, 'No tienes permiso para eliminar esta fotografía.');
    }
    if (!documentId(haircutId) || (fromRecords && !documentId(clientId))) throw httpError(400, 'Corte inválido.');
    if (fromRecords) {
      const client = await db.doc(`users/${clientId}`).get();
      if (!clientRoles.includes(client.data()?.role)) throw httpError(404, 'Cliente no encontrado.');
    }
    mediaConfigured();
    const ownerId = fromRecords ? clientId : req.user.uid;
    const photo = db.doc(`users/${ownerId}/haircuts/${haircutId}`);
    const snapshot = await photo.get();
    if (!snapshot.exists) return res.json({ success: true });
    const storedId = snapshot.data().publicId;
    const verifiedOwner = typeof storedId === 'string' && storedId.startsWith(`guerrero/users/${ownerId}/haircut/`);
    // Legacy clients could store any URL. A legacy reference is not proof of asset ownership.
    if (verifiedOwner) {
      const publicId = cloudPublicId(snapshot.data().imageUrl, cloudName);
      if (publicId !== storedId) throw httpError(409, 'No se pudo verificar la fotografía. Contacta a la barbería.');
      const params = { public_id: publicId, timestamp: Math.floor(Date.now() / 1000), invalidate: true };
      const response = await (deps.fetch || fetch)(`https://api.cloudinary.com/v1_1/${cloudName}/image/destroy`, { method: 'POST', body: new URLSearchParams({ ...params, api_key: env.CLOUDINARY_API_KEY, signature: sign(params, secret) }), signal: AbortSignal.timeout(20000) });
      const result = await response.json();
      if (!response.ok || !['ok', 'not found'].includes(result.result)) throw httpError(502, 'No se pudo eliminar la fotografía. Intenta nuevamente.');
    }
    const batch = db.batch(); batch.delete(photo); batch.delete(db.doc(`wall_posts/${ownerId}_${photo.id}`)); await batch.commit();
    res.json({ success: true, assetDeleted: verifiedOwner });
  }));
  app.post('/api/generar-corte', route(async (req, res) => {
    const { imageUrl, corteId, tipoRostro, maskUrl } = req.body;
    const requestId = req.headers['idempotency-key'];
    if (!documentId(requestId) || typeof imageUrl !== 'string' || typeof corteId !== 'string' || imageUrl.length > 2048 || maskUrl != null) throw httpError(400, 'Solicitud de generación inválida.');
    const normalized = corteId.trim().toLowerCase();
    if (!HAIRCUTS[ALIASES[normalized] || normalized]) throw httpError(400, 'Selecciona un corte disponible.');
    if (tipoRostro != null && !['OVAL', 'ROUND', 'SQUARE', 'RECTANGULAR', 'RECTANGLE', 'DIAMOND', 'HEART', 'TRIANGLE', 'OBLONG'].includes(tipoRostro)) throw httpError(400, 'Tipo de rostro inválido.');
    mediaConfigured();
    const publicId = cloudPublicId(imageUrl, cloudName);
    if (!publicId.startsWith(`guerrero/users/${req.user.uid}/`)) throw httpError(403, 'Usa una fotografía subida desde tu cuenta.');
    const upload = await db.doc(`users/${req.user.uid}/mediaUploads/${publicId.split('/').at(-1)}`).get();
    if (!upload.exists || upload.data().publicId !== publicId) throw httpError(403, 'Fotografía no autorizada.');
    if (!env.FAL_KEY) throw httpError(503, 'El servicio de IA no está disponible.');
    if (active >= maxActive) { res.set('Retry-After', '15'); throw httpError(429, 'La IA está ocupada. Intenta en unos segundos.'); }
    active++;
    let job;
    try {
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify([imageUrl, normalized, tipoRostro || null])).digest('hex');
      job = await reserveGeneration(db, req.user.uid, requestId, fingerprint, Math.max(1, Math.min(50, Number(env.AI_DAILY_LIMIT) || 5)));
      if (job.cached) return res.json(job.cached);
      ai.config({ credentials: env.FAL_KEY.trim() });
      const prompt = getHaircutPrompt(normalized, tipoRostro);
      const effectiveMask = deps.resolveMask ? await deps.resolveMask() : await resolveMaskUrl();
      const result = await ai.subscribe(env.FAL_MODEL_ENDPOINT || 'fal-ai/flux-lora-fill', { input: { prompt, image_url: imageUrl, paste_back: true, resize_to_original: true, acceleration: 'regular', num_inference_steps: 28, guidance_scale: 30, output_format: 'jpeg', ...(effectiveMask ? { mask_url: effectiveMask } : {}) }, logs: false, startTimeout: 45, timeout: 105000, abortSignal: AbortSignal.timeout(110000) });
      const resultadoUrl = result?.data?.images?.[0]?.url || result?.images?.[0]?.url || result?.data?.image?.url;
      if (typeof resultadoUrl !== 'string' || !resultadoUrl.startsWith('https://')) throw httpError(502, 'La IA no devolvió una imagen válida.');
      const payload = { success: true, resultadoUrl, corteId: normalized, tipoRostro: tipoRostro || null, requestId };
      await job.ref.update({ status: 'DONE', result: payload }); res.json(payload);
    } catch (error) {
      if (job?.ref && !job.cached) await job.ref.update({ status: 'FAILED' }).catch(() => {});
      throw error;
    } finally { active--; }
  }));
  app.use((req, res) => res.status(404).json({ success: false, error: 'Ruta no encontrada.' }));
  app.use((error, req, res, next) => {
    const status = error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : error.status || 500;
    if (status >= 500) console.error('Request failed', { path: req.path, code: error.code || error.name });
    res.status(status).json({ success: false, error: status >= 500 ? 'El servicio no está disponible. Intenta nuevamente.' : error.message });
  });
  return app;
}
module.exports = { createApp };
