const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { installAdminRoutes } = require('./admin-routes');
const { installGames, spinPrize } = require('./games');
const { authentication } = require('./security');
const { createApp } = require('./app');

test('roulette respects exact probability limits and zero-chance sectors', () => {
  const prizes = [0, 10, 0, 20, 0, 70].map(chance => ({ chance }));
  assert.deepEqual([0, 9, 10, 29, 30, 99].map(number => spinPrize(prizes, number)), [1, 1, 3, 3, 5, 5]);
});

test('the production app serves public game settings and allows signed requests from the configured web origin', async t => {
  const app = createApp({
    db: { doc: () => ({ get: async () => ({ data: () => undefined }) }) },
    authenticate: (req, res) => res.sendStatus(401),
    env: { ALLOWED_ORIGINS: 'https://web.example.test' }
  });
  const http = app.listen(0, '127.0.0.1');
  await new Promise(resolve => http.once('listening', resolve));
  t.after(() => new Promise(resolve => http.close(resolve)));
  const base = `http://127.0.0.1:${http.address().port}/api/games/`;
  for (const game of ['participacion', 'ruleta', 'ruleta/lista', 'sorteos']) {
    const response = await fetch(base + game, { headers: { Origin: 'https://other.example.test' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
  }
  const preflight = origin => fetch(base + 'ruleta/spin', {
    method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' }
  });
  assert.equal((await preflight('https://web.example.test')).headers.get('access-control-allow-origin'), 'https://web.example.test');
  assert.equal((await preflight('https://other.example.test')).headers.get('access-control-allow-origin'), null);
  const unsigned = await fetch(base + 'ruleta/spin', { method: 'POST' });
  assert.equal(unsigned.status, 401);
});

test('Games enforces roles, periods, deduplication and an irreversible draw', {
  skip: !process.env.FIRESTORE_EMULATOR_HOST
}, async t => {
  const projectId = 'demo-games-tests';
  const firebase = initializeApp({ projectId }, projectId);
  const db = getFirestore(firebase);
  const app = express();
  app.use(express.json());
  let clock = new Date('2026-12-01T05:59:59Z');
  const route = handler => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
  const authenticate = authentication({ db, auth: { verifyIdToken: async uid => ({ uid, email: uid + '@example.invalid' }) } });
  installAdminRoutes(app, { db, authenticate, route, env: {} });
  installGames(app, { db, authenticate, route, now: () => clock });
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const http = app.listen(0, '127.0.0.1');
  await new Promise(resolve => http.once('listening', resolve));
  t.after(async () => { await new Promise(resolve => http.close(resolve)); await deleteApp(firebase); });

  const owner = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' });
  assert.equal(owner.ok, true);
  for (const [uid, role, status] of [
    ['admin', 'admin', 'ACTIVE'], ['barber', 'barber', 'ACTIVE'], ['a', 'client', 'ACTIVE'],
    ['b', 'client', 'ACTIVE'], ['c', 'client', 'ACTIVE'], ['disabled', 'client', 'DISABLED']
  ]) await db.doc('users/' + uid).set({ role, status });

  const server = `http://127.0.0.1:${http.address().port}/api/`;
  async function call(path, expected, uid, body) {
    const headers = { 'Content-Type': 'application/json', ...(uid ? { Authorization: 'Bearer ' + uid } : {}) };
    const response = await fetch(server + path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  const admin = (path, body = {}, expected = 200) => call('admin/games/' + path, expected, 'admin', body);
  const publicGame = path => call('games/' + path, 200);
  const client = (path, body, uid = 'a', expected = 200) => call('games/' + path, expected, uid, body);
  const overview = await admin('overview');
  assert.equal(overview.month, '2026-11');
  assert.equal(overview.day, '2026-11-30');
  await call('admin/games/overview', 401, null, {});
  await call('admin/games/overview', 403, 'barber', {});
  await call('admin/games/overview', 403, 'a', {});
  await client('ruleta/spin', {}, 'disabled', 403);
  await client('ruleta/spin', {}, 'a', 409);

  const prizes = overview.roulette.prizes.map((prize, index) => ({ ...prize, chance: index === 1 ? 100 : 0 }));
  await admin('ruleta/save', { active: true, prizes: prizes.slice(1, 2), revision: null }, 400);
  await admin('ruleta/save', { active: true, prizes: [...prizes, ...Array(7).fill(prizes[0])], revision: null }, 400);
  await admin('ruleta/save', { active: true, prizes, revision: null });
  await admin('ruleta/save', { active: false, prizes, revision: null }, 409);
  const wheel = await publicGame('ruleta');
  assert.equal(wheel.active, true);
  assert.equal(wheel.dailyLimit, 1);
  assert.equal('chance' in wheel.prizes[0], false);
  const spin = () => client('ruleta/spin', { day: wheel.day, revision: wheel.revision });
  const spins = await Promise.all([spin(), spin()]);
  assert.deepEqual(spins[0], spins[1]);
  assert.equal(spins[0].result.index, 1);
  assert.equal(spins[0].remaining, 0);
  await client('ruleta/spin', { day: wheel.day, revision: wheel.revision, requestId: 'extra-spin' }, 'a', 429);
  assert.equal((await admin('overview')).spins.length, 1);
  await client('ruleta/result', {}, 'b').then(value => assert.equal(value.result, null));

  clock = new Date('2026-12-01T06:00:00Z');
  const month = '2026-12';
  const current = await publicGame('ruleta');
  assert.equal(current.day, '2026-12-01');
  await client('ruleta/spin', { day: wheel.day, revision: wheel.revision }, 'a', 409);
  assert.equal((await client('ruleta/result', {})).result, null);
  await admin('ruleta/save', { active: false, prizes, revision: current.revision });
  await client('ruleta/spin', { day: current.day, revision: current.revision }, 'a', 409);

  const setup = { month, title: 'Sorteo de prueba', prize: 'Corte clásico', active: true };
  await admin('sorteos/save', { ...setup, revision: null });
  const config = await publicGame('sorteos');
  assert.equal(config.month, month);
  assert.equal(config.active, true);
  const entry = { month, revision: config.revision };
  await admin('sorteos/draw', entry, 409);
  const [a, duplicate, b] = await Promise.all([
    client('sorteos/enter', entry), client('sorteos/enter', entry), client('sorteos/enter', entry, 'b')
  ]);
  assert.equal(a.ticket, duplicate.ticket);
  assert.notEqual(a.ticket, b.ticket);
  assert.equal((await admin('overview')).raffle.count, 2);
  assert.equal((await client('sorteos/result', { month })).ticket, a.ticket);
  assert.deepEqual(await publicGame('participacion'), { enabled: true });
  const inactiveWheel = await publicGame('ruleta');
  await admin('ruleta/save', { active: true, prizes, revision: inactiveWheel.revision });
  const activeWheel = await publicGame('ruleta');
  const pause = { enabled: false, revision: null };
  await call('admin/games/participacion', 403, 'a', pause);
  await call('admin/games/participacion', 403, 'barber', pause);
  await admin('participacion', pause);
  assert.deepEqual(await publicGame('participacion'), { enabled: false });
  assert.equal((await publicGame('ruleta')).participationEnabled, false);
  assert.equal((await publicGame('sorteos')).participationEnabled, false);
  await client('ruleta/spin', { day: activeWheel.day, revision: activeWheel.revision }, 'c', 423);
  await client('sorteos/enter', entry, 'c', 423);
  assert.equal((await client('ruleta/result', {}, 'c')).result, null);
  assert.equal((await client('sorteos/result', { month }, 'c')).ticket, null);
  assert.equal((await client('sorteos/result', { month })).ticket, a.ticket);
  const revision = (await admin('overview')).participation.revision;
  await admin('participacion', { enabled: true, revision: null }, 409);
  await admin('participacion', { enabled: true, revision });
  assert.equal((await publicGame('ruleta')).active, true);
  assert.equal((await publicGame('sorteos')).active, true);
  await client('ruleta/spin', { day: activeWheel.day, revision: activeWheel.revision }, 'c');
  await admin('sorteos/save', { ...setup, ...entry, prize: 'Premio cambiado' }, 409);
  await admin('sorteos/draw', entry, 409);
  await admin('sorteos/save', { ...setup, ...entry, active: false });
  const closed = await publicGame('sorteos');
  const draw = () => admin('sorteos/draw', { month, revision: closed.revision });
  const winners = await Promise.all([draw(), draw()]);
  assert.deepEqual(winners[0], winners[1]);
  assert.ok([a.ticket, b.ticket].includes(winners[0].winner.ticket));
  const winner = await publicGame('sorteos');
  assert.equal(winner.winner, winners[0].winner.ticket);
  assert.equal(JSON.stringify(winner).includes('"uid"'), false);
  await admin('sorteos/save', { ...setup, revision: winner.revision }, 409);
  assert.equal((await db.collection('adminAudit').where('action', '==', 'GAMES_RAFFLE_DRAWN').count().get()).data().count, 1);
  await call('games/sorteos?month=2027-01', 400);
  clock = new Date('2027-01-01T06:00:00Z');
  const archive = await publicGame('sorteos?month=2026-12');
  assert.equal(archive.currentMonth, '2027-01');
  assert.equal(archive.active, false);
  assert.equal(archive.winner, winner.winner);

  const participants = ['Ana', 'Beto', 'Cris', 'Dani'];
  const publish = { participants, winningSpins: [3], revision: null };
  await call('admin/games/ruleta/lista/publicar', 403, 'a', publish);
  await call('admin/games/ruleta/lista/girar', 403, 'barber', {});
  await admin('ruleta/lista/publicar', { ...publish, participants: ['Ana', ' ana '] }, 400);
  await admin('ruleta/lista/publicar', { ...publish, winningSpins: [5] }, 400);
  const first = (await admin('ruleta/lista/publicar', publish)).round;
  const publicList = (await publicGame('ruleta/lista')).round;
  assert.deepEqual(publicList.participants, participants);
  assert.equal(publicList.revision, undefined);
  assert.deepEqual((await publicGame('ruleta')).round, publicList);
  await admin('ruleta/lista/publicar', { ...publish, revision: first.revision }, 409);
  await call('admin/games/ruleta/lista/girar', 401, null, { revision: first.revision });
  await call('admin/games/ruleta/lista/girar', 403, 'a', { revision: first.revision });

  const prizeWheel = await publicGame('ruleta');
  const prizeSpin = { day: prizeWheel.day, revision: prizeWheel.revision, requestId: 'while-names-round-is-open' };
  const roundSpin = revision => admin('ruleta/lista/girar', { revision }).then(response => response.round);
  const [played, next] = await Promise.all([client('ruleta/spin', prizeSpin), roundSpin(first.revision)]);
  assert.equal(played.result.label, prizes[1].label);
  assert.equal(played.remaining, 0);
  assert.deepEqual((await publicGame('ruleta/lista')).round.draws, next.draws);
  assert.deepEqual((await client('ruleta/result', {})).result, played.result);

  await admin('participacion', { enabled: false, revision: (await admin('overview')).participation.revision });
  await client('ruleta/spin', prizeSpin, 'b', 423);
  assert.deepEqual((await publicGame('ruleta/lista')).round.draws, next.draws);
  await admin('ruleta/lista/girar', { revision: first.revision }, 409);
  const third = await roundSpin((await roundSpin(next.revision)).revision);
  assert.deepEqual(third.draws.map(draw => draw.rank), [0, 0, 1]);
  assert.equal(new Set(third.draws.map(draw => draw.index)).size, 3);
  await admin('ruleta/lista/girar', { revision: third.revision }, 409);
  assert.equal((await publicGame('ruleta/lista')).round.draws.length, 3);
  const closedList = (await admin('ruleta/lista/cerrar', { revision: third.revision })).round;
  assert.equal((await publicGame('ruleta/lista')).round, null);
  const another = (await admin('ruleta/lista/publicar', { ...publish, winningSpins: [3, 1, 2], revision: closedList.revision })).round;
  const firstWinner = await roundSpin(another.revision);
  const finished = await roundSpin((await roundSpin(firstWinner.revision)).revision);
  assert.deepEqual(finished.draws.map(draw => draw.rank), [1, 2, 3]);
  assert.equal(new Set(finished.draws.map(draw => draw.index)).size, 3);

  await t.test('admins can expand and shrink prize sectors without losing recorded spins', async () => {
    const access = (await admin('overview')).participation;
    await admin('participacion', { enabled: true, revision: access.revision });
    const previous = await publicGame('ruleta');
    const expanded = [...Array(11).fill(prizes[0]), { short: 'Extra', label: 'Premio extra', chance: 100 }];
    await admin('ruleta/save', { active: true, prizes: expanded, revision: previous.revision });
    const twelve = await publicGame('ruleta');
    assert.equal(twelve.prizes.length, 12);
    const extra = await client('ruleta/spin', {
      day: twelve.day, revision: twelve.revision, requestId: 'new-sector-spin'
    }, 'b');
    assert.equal(extra.result.index, 11);
    assert.equal(extra.result.label, 'Premio extra');
    await admin('ruleta/save', { active: true, prizes: [prizes[0], prizes[1]], revision: twelve.revision });
    assert.equal((await publicGame('ruleta')).prizes.length, 2);
    assert.deepEqual((await client('ruleta/result', {}, 'b')).result, extra.result);
  });

  await t.test('daily limits preserve prior spins, handle concurrent clicks and reset at midnight', async () => {
    await admin('ruleta/lista/cerrar', { revision: finished.revision });
    await admin('participacion', { enabled: true, revision: (await admin('overview')).participation.revision });
    clock = new Date('2027-01-02T05:59:59Z');
    const initial = await publicGame('ruleta');
    await admin('ruleta/save', { active: true, prizes, revision: initial.revision, dailyLimit: 4 }, 400);
    await call('admin/games/ruleta/save', 403, 'a', { active: true, prizes, revision: initial.revision, dailyLimit: 3 });

    const legacyResult = { index: 3, label: 'Premio anterior', revision: initial.revision };
    await db.doc('games/roulette/days/' + initial.day + '/spins/b').set({
      result: legacyResult, clientName: 'Cliente', createdAt: clock
    });
    const legacy = await client('ruleta/result', {}, 'b');
    assert.equal(legacy.remaining, 0);
    assert.deepEqual(legacy.results, [legacyResult]);

    await admin('ruleta/save', { active: true, prizes, revision: initial.revision, dailyLimit: 2 });
    const two = await publicGame('ruleta');
    assert.equal(two.dailyLimit, 2);
    assert.equal((await client('ruleta/result', {}, 'b')).remaining, 1);
    const spinAt = (config, requestId) => ({ day: config.day, revision: config.revision, requestId });
    const second = await client('ruleta/spin', spinAt(two, 'second'), 'b');
    assert.equal(second.remaining, 0);
    assert.deepEqual(second.results, [legacyResult, second.result]);
    await client('ruleta/spin', spinAt(two, 'extra-spin'), 'b', 429);

    await admin('ruleta/save', { active: true, prizes, revision: two.revision, dailyLimit: 3 });
    const three = await publicGame('ruleta');
    assert.equal((await client('ruleta/result', {}, 'b')).remaining, 1);
    const identifiers = ['tab-1', 'tab-2', 'tab-3'];
    const concurrent = await Promise.all(identifiers.map(id => fetch(server + 'games/ruleta/spin', {
      method: 'POST', headers: { Authorization: 'Bearer b', 'Content-Type': 'application/json' },
      body: JSON.stringify(spinAt(three, id))
    })));
    assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 429, 429]);
    const winnerIndex = concurrent.findIndex(response => response.ok);
    const completed = await concurrent[winnerIndex].json();
    assert.equal(completed.remaining, 0);
    assert.deepEqual(await client('ruleta/spin', spinAt(three, identifiers[winnerIndex]), 'b'), completed);
    assert.equal((await admin('overview')).spins.filter(item => item.uid === 'b').length, 3);

    await admin('ruleta/save', { active: true, prizes, dailyLimit: 1, revision: three.revision });
    const reduced = await client('ruleta/result', {}, 'b');
    assert.equal(reduced.dailyLimit, 1);
    assert.equal(reduced.remaining, 0);
    assert.equal(reduced.results.length, 3);
    clock = new Date('2027-01-02T06:00:00Z');
    const tomorrow = await client('ruleta/result', {}, 'b');
    assert.equal(tomorrow.day, '2027-01-02');
    assert.equal(tomorrow.remaining, 1);
    assert.deepEqual(tomorrow.results, []);
  });
});
