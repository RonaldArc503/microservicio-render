const { randomInt, randomUUID } = require('node:crypto');
const { FieldValue } = require('firebase-admin/firestore');
const { httpError } = require('./security');

const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/El_Salvador' });
const monthPattern = /^20\d{2}-(0[1-9]|1[0-2])$/;
const defaultPrizes = [
  { short: 'Corte', label: 'Corte clásico', chance: 5 },
  { short: '10 %', label: '10 % de descuento', chance: 15 },
  { short: 'Barba', label: 'Perfilado de barba', chance: 10 },
  { short: 'Diseño', label: 'Diseño de líneas', chance: 10 },
  { short: '15 %', label: '15 % de descuento', chance: 10 },
  { short: 'Sin premio', label: 'Sin premio esta vez', chance: 50 }
];
const defaultRoulette = { active: false, prizes: defaultPrizes, revision: null };
const defaultRaffle = { active: false, title: '', prize: '', count: 0, winner: null, revision: null };
const label = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;

function spinPrize(prizes, number) {
  return prizes.findIndex(prize => (number -= prize.chance) < 0);
}

function installGames(app, { db, authenticate, route, now = () => new Date() }) {
  const roulette = () => db.doc('games/roulette');
  const raffle = month => db.doc('games/raffle-' + month);
  const daySpins = day => roulette().collection('days').doc(day).collection('spins');
  const today = () => dateFormat.format(now());
  const thisMonth = () => today().slice(0, 7);
  const adminPost = (path, handler) => app.post('/api/admin/games/' + path, route(handler));
  const clientPost = (path, handler) => app.post('/api/games/' + path, authenticate, route(async (req, res) => {
    if (req.user.role !== 'client') throw httpError(403, 'Games está disponible para cuentas de cliente.');
    await handler(req, res);
  }));
  const raffleMonth = req => {
    const month = req.body?.month;
    if (typeof month !== 'string' || !monthPattern.test(month)) throw httpError(400, 'Selecciona un mes válido.');
    return month;
  };
  const guardRevision = (request, stored) => {
    if (request.revision !== stored.revision) throw httpError(409, 'La configuración cambió. Actualiza la vista e inténtalo otra vez.');
  };
  const audit = (tx, actor, action, targetId, details) => tx.create(db.collection('adminAudit').doc(), {
    action, targetId, actorId: actor.uid, actorEmail: actor.email, details,
    source: 'ADMIN_PANEL', createdAt: FieldValue.serverTimestamp()
  });
  const publicRoulette = (config, day) => ({
    active: config.active, revision: config.revision, day,
    prizes: config.prizes.map(({ short, label }) => ({ short, label }))
  });
  const publicRaffle = (config, month, currentMonth) => ({
    active: month === currentMonth && config.active, title: config.title, prize: config.prize, revision: config.revision,
    month, currentMonth, winner: config.winner?.ticket ?? null
  });

  app.get('/api/games/ruleta', route(async (_, res) => {
    res.json(publicRoulette((await roulette().get()).data() || defaultRoulette, today()));
  }));
  app.get('/api/games/sorteos', route(async (req, res) => {
    const currentMonth = thisMonth();
    const month = req.query.month ?? currentMonth;
    if (typeof month !== 'string' || !monthPattern.test(month) || month > currentMonth) {
      throw httpError(400, 'Selecciona el mes actual o un mes anterior.');
    }
    res.json(publicRaffle((await raffle(month).get()).data() || defaultRaffle, month, currentMonth));
  }));

  clientPost('ruleta/result', async (req, res) => {
    res.json({ result: (await daySpins(today()).doc(req.user.uid).get()).data()?.result ?? null });
  });
  clientPost('ruleta/spin', async (req, res) => {
    const day = today();
    const ref = daySpins(day).doc(req.user.uid);
    const result = await db.runTransaction(async tx => {
      const [settings, previous] = await Promise.all([tx.get(roulette()), tx.get(ref)]);
      if (previous.exists) return previous.get('result');
      const config = settings.data() || defaultRoulette;
      if (!config.active) throw httpError(409, 'La ruleta está pausada.');
      if (req.body?.day !== day) throw httpError(409, 'Cambió el día de juego. Actualiza la vista.');
      guardRevision(req.body, config);
      const index = spinPrize(config.prizes, randomInt(100));
      const record = { index, label: config.prizes[index].label, revision: config.revision };
      tx.create(ref, { result: record, clientName: req.user.name || '', createdAt: FieldValue.serverTimestamp() });
      return record;
    });
    res.json({ result });
  });
  clientPost('sorteos/result', async (req, res) => {
    const month = raffleMonth(req);
    res.json({ ticket: (await raffle(month).collection('entries').doc(req.user.uid).get()).get('ticket') ?? null });
  });
  clientPost('sorteos/enter', async (req, res) => {
    const month = raffleMonth(req);
    const ref = raffle(month);
    const entry = ref.collection('entries').doc(req.user.uid);
    const ticket = await db.runTransaction(async tx => {
      const [settings, previous] = await Promise.all([tx.get(ref), tx.get(entry)]);
      if (previous.exists) return previous.get('ticket');
      const config = settings.data() || defaultRaffle;
      if (month !== thisMonth() || !config.active || config.winner) throw httpError(409, 'Las inscripciones están cerradas.');
      guardRevision(req.body, config);
      const number = config.count + 1;
      const ticket = 'GB-' + month.replace('-', '') + '-' + String(number).padStart(6, '0');
      tx.create(entry, { ticket, createdAt: FieldValue.serverTimestamp() });
      tx.create(ref.collection('tickets').doc(String(number)), { ticket, uid: req.user.uid });
      tx.update(ref, { count: number });
      return ticket;
    });
    res.json({ ticket });
  });

  adminPost('overview', async (req, res) => {
    const month = req.body?.month ? raffleMonth(req) : thisMonth();
    const day = today();
    const [wheel, drawing, spins] = await Promise.all([
      roulette().get(), raffle(month).get(), daySpins(day).orderBy('createdAt', 'desc').limit(20).get()
    ]);
    res.json({
      month, currentMonth: day.slice(0, 7), roulette: wheel.data() || defaultRoulette,
      raffle: drawing.data() || defaultRaffle, day,
      spins: spins.docs.map(doc => ({
        uid: doc.id, clientName: doc.get('clientName') || '', label: doc.get('result.label'), at: doc.get('createdAt').toMillis()
      }))
    });
  });

  adminPost('ruleta/save', async (req, res) => {
    const { active, prizes } = req.body || {};
    if (typeof active !== 'boolean' || !Array.isArray(prizes) || prizes.length !== defaultPrizes.length ||
      !prizes.every(prize => label(prize?.short, 14) && label(prize.label, 80) &&
        Number.isInteger(prize.chance) && prize.chance >= 0 && prize.chance <= 100) ||
      prizes.reduce((sum, prize) => sum + prize.chance, 0) !== 100) {
      throw httpError(400, 'Completa los seis resultados y haz que las probabilidades sumen 100 %.');
    }
    const values = prizes.map(({ short, label, chance }) => ({ short: short.trim(), label: label.trim(), chance }));
    const ref = roulette();
    await db.runTransaction(async tx => {
      const config = (await tx.get(ref)).data() || defaultRoulette;
      guardRevision(req.body, config);
      tx.set(ref, { active, prizes: values, revision: randomUUID() });
      audit(tx, req.user, 'GAMES_ROULETTE_SAVED', 'roulette', { active, prizes: values });
    });
    res.json({ success: true });
  });

  adminPost('sorteos/save', async (req, res) => {
    const month = raffleMonth(req);
    const { active, title, prize } = req.body;
    if (month < thisMonth() || typeof active !== 'boolean' || !label(title, 80) || !label(prize, 120)) {
      throw httpError(400, 'Completa el título y el premio de un mes vigente o futuro.');
    }
    const ref = raffle(month);
    await db.runTransaction(async tx => {
      const config = (await tx.get(ref)).data() || defaultRaffle;
      guardRevision(req.body, config);
      if (config.winner) throw httpError(409, 'Este sorteo ya tiene ganador.');
      if (config.count && (title.trim() !== config.title || prize.trim() !== config.prize)) {
        throw httpError(409, 'El título y el premio se mantienen después de la primera inscripción.');
      }
      tx.set(ref, { ...config, active, title: title.trim(), prize: prize.trim(), revision: randomUUID() });
      audit(tx, req.user, 'GAMES_RAFFLE_SAVED', 'raffle-' + month, { active, title: title.trim(), prize: prize.trim() });
    });
    res.json({ success: true });
  });

  adminPost('sorteos/draw', async (req, res) => {
    const month = raffleMonth(req);
    const ref = raffle(month);
    const winner = await db.runTransaction(async tx => {
      const config = (await tx.get(ref)).data() || defaultRaffle;
      if (config.winner) return config.winner;
      guardRevision(req.body, config);
      if ((month >= thisMonth() && config.active) || !config.count) {
        throw httpError(409, 'Para sortear, cierra las inscripciones y confirma que haya participantes.');
      }
      const number = randomInt(1, config.count + 1);
      const ticket = (await tx.get(ref.collection('tickets').doc(String(number)))).data();
      const winner = { uid: ticket.uid, ticket: ticket.ticket };
      tx.update(ref, { active: false, winner, revision: randomUUID(), drawnAt: FieldValue.serverTimestamp() });
      audit(tx, req.user, 'GAMES_RAFFLE_DRAWN', 'raffle-' + month, { ...winner, entrants: config.count });
      return winner;
    });
    res.json({ winner });
  });
}

module.exports = { installGames, spinPrize };
