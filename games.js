const { randomInt, randomUUID } = require('node:crypto');
const { FieldValue } = require('firebase-admin/firestore');
const { documentId, httpError } = require('./security');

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
const dailySpinLimits = [1, 2, 3];
const defaultRoulette = { active: false, prizes: defaultPrizes, dailyLimit: 1, revision: null };
const defaultParticipation = { enabled: true, revision: null };
const defaultListWheel = { active: false, participants: [], winningSpins: [], draws: [], roundId: null, revision: null };
const defaultRaffle = { active: false, title: '', prize: '', count: 0, winner: null, revision: null };
const label = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;

function spinPrize(prizes, number) {
  return prizes.findIndex(prize => (number -= prize.chance) < 0);
}

const dailyLimitFor = config => dailySpinLimits.includes(config.dailyLimit) ? config.dailyLimit : defaultRoulette.dailyLimit;

function spinAttempts(data) {
  if (Array.isArray(data?.attempts)) return data.attempts;
  // Older daily records contain the first result directly.
  return data?.result ? [{ result: data.result, at: data.createdAt?.toMillis?.() ?? null }] : [];
}

function spinState(day, dailyLimit, attempts, result = attempts.at(-1)?.result ?? null) {
  return { day, dailyLimit, remaining: Math.max(0, dailyLimit - attempts.length), result, results: attempts.map(spin => spin.result) };
}

function installGames(app, { db, authenticate, route, now = () => new Date() }) {
  const roulette = () => db.doc('games/roulette');
  const listWheel = () => db.doc('games/roulette-list');
  const participation = () => db.doc('games/participation');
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
    if (request?.revision !== stored.revision) throw httpError(409, 'La configuración cambió. Actualiza la vista e inténtalo otra vez.');
  };
  const audit = (tx, actor, action, targetId, details) => tx.create(db.collection('adminAudit').doc(), {
    action, targetId, actorId: actor.uid, actorEmail: actor.email, details,
    source: 'ADMIN_PANEL', createdAt: FieldValue.serverTimestamp()
  });
  const publicRoulette = (config, day) => ({
    active: config.active, revision: config.revision, day, dailyLimit: dailyLimitFor(config),
    prizes: config.prizes.map(({ short, label }) => ({ short, label }))
  });
  const publicRaffle = (config, month, currentMonth) => ({
    active: month === currentMonth && config.active, title: config.title, prize: config.prize, revision: config.revision,
    month, currentMonth, winner: config.winner?.ticket ?? null
  });
  const publicList = config => config?.active ? {
    roundId: config.roundId, participants: config.participants, winningSpins: config.winningSpins, draws: config.draws
  } : null;
  const isParticipationEnabled = snapshot => snapshot.data()?.enabled !== false;
  const requireParticipation = snapshot => {
    if (!isParticipationEnabled(snapshot)) throw httpError(423, 'La participación en Games está pausada.');
  };

  app.get('/api/games/participacion', route(async (_, res) => {
    res.json({ enabled: isParticipationEnabled(await participation().get()) });
  }));

  app.get('/api/games/ruleta', route(async (_, res) => {
    const [settings, list, access] = await Promise.all([roulette().get(), listWheel().get(), participation().get()]);
    res.json({
      ...publicRoulette(settings.data() || defaultRoulette, today()), round: publicList(list.data()),
      participationEnabled: isParticipationEnabled(access)
    });
  }));
  app.get('/api/games/ruleta/lista', route(async (_, res) => {
    res.json({ round: publicList((await listWheel().get()).data()) });
  }));
  app.get('/api/games/sorteos', route(async (req, res) => {
    const currentMonth = thisMonth();
    const month = req.query.month ?? currentMonth;
    if (typeof month !== 'string' || !monthPattern.test(month) || month > currentMonth) {
      throw httpError(400, 'Selecciona el mes actual o un mes anterior.');
    }
    const [drawing, access] = await Promise.all([raffle(month).get(), participation().get()]);
    res.json({
      ...publicRaffle(drawing.data() || defaultRaffle, month, currentMonth),
      participationEnabled: isParticipationEnabled(access)
    });
  }));

  clientPost('ruleta/result', async (req, res) => {
    const day = today();
    const [settings, previous] = await Promise.all([roulette().get(), daySpins(day).doc(req.user.uid).get()]);
    res.json(spinState(day, dailyLimitFor(settings.data() || defaultRoulette), spinAttempts(previous.data())));
  });
  clientPost('ruleta/spin', async (req, res) => {
    const day = today();
    const requestId = req.body?.requestId;
    if (requestId !== undefined && !documentId(requestId)) throw httpError(400, 'La solicitud de giro es inválida.');
    const ref = daySpins(day).doc(req.user.uid);
    const state = await db.runTransaction(async tx => {
      const [settings, previous, list, access] = await Promise.all([
        tx.get(roulette()), tx.get(ref), tx.get(listWheel()), tx.get(participation())
      ]);
      const config = settings.data() || defaultRoulette;
      const dailyLimit = dailyLimitFor(config);
      const attempts = spinAttempts(previous.data());
      const replay = requestId === undefined ? attempts.at(-1) : attempts.find(spin => spin.requestId === requestId);
      if (replay) return spinState(day, dailyLimit, attempts, replay.result);
      requireParticipation(access);
      if (list.get('active')) throw httpError(409, 'La ruleta por lista solo puede girarla el administrador.');
      if (!config.active) throw httpError(409, 'La ruleta está pausada.');
      if (req.body?.day !== day || today() !== day) throw httpError(409, 'Cambió el día de juego. Actualiza la vista.');
      if (attempts.length >= dailyLimit) throw httpError(429, 'Ya usaste todos tus giros de hoy.');
      guardRevision(req.body, config);
      const index = spinPrize(config.prizes, randomInt(100));
      const result = { index, label: config.prizes[index].label, revision: config.revision };
      const updated = [...attempts, { requestId: requestId ?? null, result, at: now().getTime() }];
      tx.set(ref, { attempts: updated, result, clientName: req.user.name || '', createdAt: FieldValue.serverTimestamp() });
      return spinState(day, dailyLimit, updated);
    });
    res.json(state);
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
      const [settings, previous, access] = await Promise.all([tx.get(ref), tx.get(entry), tx.get(participation())]);
      if (previous.exists) return previous.get('ticket');
      requireParticipation(access);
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
    const [wheel, drawing, spins, list, access] = await Promise.all([
      roulette().get(), raffle(month).get(), daySpins(day).orderBy('createdAt', 'desc').limit(20).get(),
      listWheel().get(), participation().get()
    ]);
    const config = wheel.data() || defaultRoulette;
    res.json({
      month, currentMonth: day.slice(0, 7), roulette: { ...config, dailyLimit: dailyLimitFor(config) },
      listWheel: list.data() || defaultListWheel,
      participation: access.data() || defaultParticipation,
      raffle: drawing.data() || defaultRaffle, day,
      spins: spins.docs.flatMap(doc => {
        const data = doc.data();
        return spinAttempts(data).toReversed().map(({ result, at }) => ({
          uid: doc.id, clientName: data.clientName || '', label: result.label, at
        }));
      }).sort((first, second) => second.at - first.at).slice(0, 20)
    });
  });

  adminPost('participacion', async (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') throw httpError(400, 'Selecciona un estado de participación válido.');
    const ref = participation();
    await db.runTransaction(async tx => {
      const config = (await tx.get(ref)).data() || defaultParticipation;
      guardRevision(req.body, config);
      if (config.enabled === enabled) return;
      tx.set(ref, { enabled, revision: randomUUID() });
      audit(tx, req.user, 'GAMES_PARTICIPATION_CHANGED', ref.id, { enabled });
    });
    res.json({ enabled });
  });

  adminPost('ruleta/lista/publicar', async (req, res) => {
    const { participants, winningSpins } = req.body || {};
    if (!Array.isArray(participants) || participants.length < 2 || participants.length > 60 ||
      !participants.every(name => label(name, 60) && !/[\r\n\u0000-\u001f]/u.test(name))) {
      throw httpError(400, 'Ingresa de 2 a 60 nombres, uno por línea, de hasta 60 caracteres.');
    }
    const names = participants.map(name => name.trim().replace(/\s+/g, ' '));
    if (new Set(names.map(name => name.normalize('NFC').toLocaleLowerCase('es'))).size !== names.length) {
      throw httpError(400, 'Hay nombres repetidos. Usa apodos distintos para distinguirlos.');
    }
    if (!Array.isArray(winningSpins) || !winningSpins.length ||
      winningSpins.length > names.length || new Set(winningSpins).size !== winningSpins.length ||
      !winningSpins.every(number => Number.isInteger(number) && number >= 1 && number <= names.length)) {
      throw httpError(400, 'Indica salidas ganadoras distintas dentro del número de participantes.');
    }
    const ref = listWheel();
    const positions = [...winningSpins].sort((first, second) => first - second);
    const round = await db.runTransaction(async tx => {
      const config = (await tx.get(ref)).data() || defaultListWheel;
      guardRevision(req.body, config);
      if (config.active) throw httpError(409, 'Cierra la ruleta publicada antes de iniciar una nueva.');
      const roundId = randomUUID();
      const round = { active: true, participants: names, winningSpins: positions, draws: [], roundId, revision: randomUUID() };
      tx.set(ref, round);
      audit(tx, req.user, 'GAMES_LIST_WHEEL_PUBLISHED', roundId, { participants: names.length, winningSpins: positions });
      return round;
    });
    res.json({ round });
  });

  adminPost('ruleta/lista/girar', async (req, res) => {
    const ref = listWheel();
    const round = await db.runTransaction(async tx => {
      const config = (await tx.get(ref)).data() || defaultListWheel;
      guardRevision(req.body, config);
      if (!config.active || config.draws.length >= config.winningSpins.at(-1)) {
        throw httpError(409, 'Esta ruleta no tiene salidas pendientes.');
      }
      const used = new Set(config.draws.map(draw => draw.index));
      const available = config.participants.map((_, index) => index).filter(index => !used.has(index));
      const index = available[randomInt(available.length)];
      const spin = config.draws.length + 1;
      const draw = { index, rank: config.winningSpins.indexOf(spin) + 1 };
      const round = { ...config, draws: [...config.draws, draw], revision: randomUUID() };
      tx.update(ref, { draws: round.draws, revision: round.revision });
      audit(tx, req.user, 'GAMES_LIST_WHEEL_SPUN', config.roundId, { spin, rank: draw.rank, name: config.participants[index] });
      return round;
    });
    res.json({ round });
  });

  adminPost('ruleta/lista/cerrar', async (req, res) => {
    const ref = listWheel();
    const round = await db.runTransaction(async tx => {
      const config = (await tx.get(ref)).data() || defaultListWheel;
      guardRevision(req.body, config);
      if (!config.active) return config;
      const ended = { active: false, revision: randomUUID() };
      tx.update(ref, ended);
      audit(tx, req.user, 'GAMES_LIST_WHEEL_CLOSED', config.roundId, { draws: config.draws.length });
      return { ...config, ...ended };
    });
    res.json({ round });
  });

  adminPost('ruleta/save', async (req, res) => {
    const { active, prizes, dailyLimit } = req.body || {};
    if (dailyLimit !== undefined && !dailySpinLimits.includes(dailyLimit)) {
      throw httpError(400, 'Escoge 1, 2 o 3 giros diarios por cliente.');
    }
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
      const limit = dailyLimit ?? dailyLimitFor(config);
      tx.set(ref, { active, prizes: values, dailyLimit: limit, revision: randomUUID() });
      audit(tx, req.user, 'GAMES_ROULETTE_SAVED', 'roulette', { active, prizes: values, dailyLimit: limit });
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
