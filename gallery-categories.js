const { FieldValue } = require('firebase-admin/firestore');
const { httpError } = require('./security');

const defaults = {
  hombre: 'Hombre', mis_cortes: 'Barbería', mujer: 'Mujer', ninos: 'Niños',
  destacados_mundial: 'Destacados', rayas: 'Diseños', mundial: 'Mundial',
  antes_despues: 'Antes/Después', rizados: 'Rizados'
};
const isCategoryId = value => typeof value === 'string' && value.length <= 60 &&
  /^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(value) && value !== 'el_muro';
const slug = name => name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const settingsRef = db => db.doc('gallerySettings/categories');

function galleryCategories(snapshot) {
  const categories = new Map(Object.entries(defaults).map(([id, name]) => [id, { id, name, active: true }]));
  const stored = snapshot.data()?.categories;
  for (const row of Array.isArray(stored) ? stored : []) {
    if (isCategoryId(row?.id) && typeof row.name === 'string' && row.name.trim() && typeof row.active === 'boolean') {
      categories.set(row.id, { id: row.id, name: row.name, active: row.active });
    }
  }
  return categories;
}

async function requireActiveCategory(db, tx, id) {
  const category = galleryCategories(await tx.get(settingsRef(db))).get(id);
  if (!category) throw httpError(400, 'Elige una categoría válida.');
  if (!category.active) throw httpError(409, 'La categoría ya no está disponible. Actualiza la lista.');
}

async function readGalleryCategories(db) {
  return [...galleryCategories(await settingsRef(db).get()).values()];
}

function installGalleryCategories(app, { db, route }) {
  app.get('/api/gallery/categories', route(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=20, s-maxage=20');
    res.json({ categories: await readGalleryCategories(db) });
  }));
}

function installGalleryCategoryAdmin(app, { db, route }) {
  app.post('/api/admin/catalog/categories', route(async (req, res) => {
    const settings = settingsRef(db);
    const { action, id, name, active } = req.body || {};
    const label = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
    if (action === 'create' || action === 'rename') {
      if (label.length > 60 || !isCategoryId(slug(label))) throw httpError(400, 'Escribe un nombre de categoría válido.');
    } else if (action !== 'availability' || typeof active !== 'boolean') {
      throw httpError(400, 'Acción de categoría inválida.');
    }
    if (action !== 'create' && !isCategoryId(id)) throw httpError(400, 'Categoría inválida.');

    const categories = await db.runTransaction(async tx => {
      const rows = galleryCategories(await tx.get(settings));
      const key = action === 'create' ? slug(label) : id;
      const previous = rows.get(key);
      if (action === 'create' && previous) throw httpError(409, 'Ya existe una categoría con ese nombre.');
      if (action !== 'create' && !previous) throw httpError(404, 'No se encontró la categoría.');
      if (action !== 'availability' && [...rows.values()].some(row => row.id !== key && slug(row.name) === slug(label))) {
        throw httpError(409, 'Ya existe una categoría con ese nombre.');
      }
      const next = { id: key, name: action === 'availability' ? previous.name : label,
        active: action === 'availability' ? active : previous?.active ?? true };
      const audit = db.collection('adminAudit').doc();
      rows.set(key, next);
      const all = [...rows.values()];
      tx.set(settings, { categories: all });
      tx.create(audit, { action: 'GALLERY_CATEGORY_' + action.toUpperCase(), targetId: key,
        actorId: req.user.uid, actorEmail: req.user.email || '', details: next,
        source: 'ADMIN_PANEL', createdAt: FieldValue.serverTimestamp() });
      return all;
    });
    res.json({ categories });
  }));
}

module.exports = { installGalleryCategories, installGalleryCategoryAdmin, isCategoryId, readGalleryCategories, requireActiveCategory };
