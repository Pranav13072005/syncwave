// SyncWave stress test: many simulated clients against a REAL server process.
//
//   node scripts/stress.js [clients=60] [lateJoiners=10]
//
// Spawns its own server (index.js) on a spare port, so it never touches a
// running dev server. Each simulated client is a real socket.io-client
// connection that behaves like Room.jsx: joins a room, confirms the track as
// ready, and on an automatic reconnect re-joins the same room (new socket.id)
// and re-confirms ready.
//
// Checks INVARIANTS, not timings, for pass/fail:
//   - every client converges to the same room state as every other client
//   - the member list contains exactly the currently connected sockets (no ghosts)
//   - exactly one host at all times, and it is a connected member
//   - playback.version only increases on any client (never goes backwards)
//   - membership churn / reconnects / host changes never bump playback.version
//   - host failover picks the co-host first, else the longest-connected member
// Timings (fan-out latency, reconnect time) are printed for information only;
// they are loopback numbers (same machine), NOT real-network numbers.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');

const N = Number(process.argv[2]) || 60; // total initial clients, including the host
const LATE = Number(process.argv[3]) || 10;
const PORT = 3200 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;
const SERVER_DIR = path.join(__dirname, '..');
const WAV = fs.readFileSync(path.join(SERVER_DIR, 'public', 'audio', 'test-tone.wav'));
const FAKE_DURATION_SEC = 600; // long enough that the server's end timer never fires mid-test

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : null;
};
const stats = (arr) => `p50=${pct(arr, 0.5)}ms p95=${pct(arr, 0.95)}ms max=${Math.max(...arr)}ms`;

function check(scenario, name, ok, detail = '') {
  results.push({ scenario, name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

function emitAck(socket, event, payload, timeoutMs = 5000) {
  return new Promise((resolve) =>
    socket.timeout(timeoutMs).emit(event, payload, (err, res) => resolve(err ? { ok: false, error: 'ACK_TIMEOUT' } : res)),
  );
}

async function waitFor(pred, timeoutMs, label) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${label}`);
    await sleep(20);
  }
}

// ---- simulated client (mirrors what Room.jsx does) ----
function makeClient(name) {
  const c = {
    name,
    roomCode: null,
    last: null, // latest room state seen (ack or broadcast)
    updates: 0,
    regressions: 0, // times a room:update carried a LOWER playback.version than already seen
    rejoins: 0,
    rejoinErrors: 0,
    droppedAt: null,
    reconnectMs: [],
    socket: io(BASE, { transports: ['websocket'], reconnectionDelay: 100, reconnectionDelayMax: 300 }),
  };
  const accept = (s) => {
    if (c.last && s.playback.version < c.last.playback.version) c.regressions++;
    c.last = s;
  };
  c.socket.on('room:update', (s) => {
    c.updates++;
    accept(s);
  });
  // Same as Room.jsx: on automatic reconnect, re-join the same room by code,
  // then re-confirm the current track (we have it "decoded" already).
  c.socket.io.on('reconnect', async () => {
    if (!c.roomCode) return;
    const r = await emitAck(c.socket, 'room:join', { roomCode: c.roomCode, name });
    if (!r.ok) {
      c.rejoinErrors++;
      return;
    }
    accept(r.state);
    if (r.state.track) await emitAck(c.socket, 'track:ready', { version: r.state.track.version, durationSec: FAKE_DURATION_SEC });
    if (c.droppedAt) c.reconnectMs.push(Date.now() - c.droppedAt);
    c.droppedAt = null;
    c.rejoins++;
  });
  c.connected = () => new Promise((r) => (c.socket.connected ? r() : c.socket.once('connect', r)));
  // Simulates a network drop: kills the transport WITHOUT telling socket.io
  // it was intentional, so the client auto-reconnects (exactly like Wi-Fi loss).
  c.drop = () => {
    c.droppedAt = Date.now();
    c.socket.io.engine.close();
  };
  return c;
}

// Fingerprint of the parts of room state every client must agree on.
const fingerprint = (s) =>
  JSON.stringify({
    pv: s.playback.version,
    status: s.playback.status,
    anchor: s.playback.anchorServerTime,
    pos: s.playback.positionSec,
    tv: s.track?.version ?? null,
    host: s.hostId,
    co: s.clients.filter((x) => x.isCoHost).map((x) => x.id).sort(),
    ids: s.clients.map((x) => x.id).sort(),
    ready: s.clients.filter((x) => x.isReady).length,
  });

// Wait until no client has received a room:update for `quietMs`.
async function settle(clients, quietMs = 400, timeoutMs = 15000) {
  const start = Date.now();
  let lastTotal = -1;
  let quietSince = Date.now();
  for (;;) {
    const total = clients.reduce((n, c) => n + c.updates, 0);
    if (total !== lastTotal) {
      lastTotal = total;
      quietSince = Date.now();
    }
    if (Date.now() - quietSince >= quietMs) return;
    if (Date.now() - start > timeoutMs) throw new Error('room never went quiet');
    await sleep(25);
  }
}

function checkConverged(scenario, clients, expectedCount) {
  const fps = new Set(clients.map((c) => fingerprint(c.last)));
  check(scenario, 'all clients see identical room state', fps.size === 1, `${fps.size} distinct state(s) across ${clients.length} clients`);
  const s = clients[0].last;
  const liveIds = clients.map((c) => c.socket.id).sort();
  const stateIds = s.clients.map((x) => x.id).sort();
  check(scenario, `member list = exactly the ${expectedCount} connected sockets (no ghosts/duplicates)`,
    stateIds.length === expectedCount && JSON.stringify(stateIds) === JSON.stringify(liveIds), `state has ${stateIds.length}`);
  const hosts = s.clients.filter((x) => x.isHost);
  check(scenario, 'exactly one host, and it is a connected member', hosts.length === 1 && liveIds.includes(s.hostId));
  return s;
}

function expectedHostAfterLeaving(state, leavingId) {
  // Mirror of roomManager.promoteNewHost: co-host with earliest joinedAt,
  // else anyone with earliest joinedAt; ties keep Map insertion order.
  const rest = state.clients.filter((x) => x.id !== leavingId);
  const pick = (list) => list.reduce((best, x) => (!best || x.joinedAt < best.joinedAt ? x : best), null);
  return (pick(rest.filter((x) => x.isCoHost)) || pick(rest))?.id ?? null;
}

async function startServer() {
  const child = spawn(process.execPath, ['index.js'], { cwd: SERVER_DIR, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(BASE);
      return child;
    } catch {
      await sleep(100);
    }
  }
  child.kill();
  throw new Error('server did not start');
}

(async () => {
  console.log(`SyncWave stress test: ${N} clients + ${LATE} late joiners, server on :${PORT}\n`);
  const server = await startServer();
  const all = [];
  let uploadedFile = null;
  try {
    // ---------- 1. join storm ----------
    console.log(`[1] Join storm: host + ${N - 1} clients join at the same time`);
    const host = makeClient('Host');
    all.push(host);
    await host.connected();
    const created = await emitAck(host.socket, 'room:create', { name: 'Host' });
    const code = created.state.roomCode;
    host.roomCode = code;
    host.last = created.state;
    const guests = Array.from({ length: N - 1 }, (_, i) => makeClient(`Guest${i + 1}`));
    all.push(...guests);
    await Promise.all(guests.map((g) => g.connected()));
    const t0 = Date.now();
    const acks = await Promise.all(guests.map((g) => emitAck(g.socket, 'room:join', { roomCode: code, name: g.name })));
    const joinWallMs = Date.now() - t0;
    guests.forEach((g, i) => {
      g.roomCode = code;
      if (acks[i].ok && (!g.last || acks[i].state.clients.length > g.last.clients.length)) g.last = acks[i].state;
    });
    check('join', `all ${N - 1} joins acknowledged ok`, acks.every((a) => a.ok), `${joinWallMs}ms for all`);
    await settle(all);
    checkConverged('join', all, N);

    // ---------- 2. upload + everyone ready ----------
    console.log(`\n[2] Upload a track over HTTP, all ${N} clients confirm ready`);
    const tok = await emitAck(host.socket, 'track:requestUploadToken', {});
    const form = new FormData();
    form.append('file', new Blob([WAV], { type: 'audio/wav' }), 'test-tone.wav');
    const up = await (await fetch(`${BASE}/api/upload`, { method: 'POST', headers: { 'x-upload-token': tok.token }, body: form })).json();
    uploadedFile = up.track?.storedFilename;
    check('upload', 'upload accepted', up.ok === true);
    const ready = await Promise.all(all.map((c) => emitAck(c.socket, 'track:ready', { version: up.track.version, durationSec: FAKE_DURATION_SEC })));
    check('upload', 'all track:ready acks ok', ready.every((r) => r.ok));
    await settle(all);
    const sReady = checkConverged('upload', all, N);
    check('upload', `all ${N} marked ready`, sReady.clients.every((x) => x.isReady));

    // ---------- 3. play fan-out ----------
    console.log(`\n[3] Host presses play: one broadcast to ${N} clients`);
    const vBefore = host.last.playback.version;
    const fanout = all.map(
      (c) =>
        new Promise((resolve) => {
          const h = (s) => {
            if (s.playback.status === 'playing' && s.playback.version > vBefore) {
              c.socket.off('room:update', h);
              resolve(Date.now());
            }
          };
          c.socket.on('room:update', h);
        }),
    );
    const tPlay = Date.now();
    const playAck = await emitAck(host.socket, 'playback:play', {});
    const arrivals = (await Promise.all(fanout)).map((t) => t - tPlay);
    check('play', 'play accepted', playAck.ok === true);
    console.log(`        fan-out latency (loopback): ${stats(arrivals)}`);
    await settle(all);
    const sPlay = checkConverged('play', all, N);
    check('play', 'anchor is ~1s in the future at broadcast time', sPlay.playback.anchorServerTime - tPlay >= 900);
    const playingVersion = sPlay.playback.version;

    // ---------- 4. diagnostics burst (shows the N^2 cost) ----------
    console.log(`\n[4] Every client sends one drift report (diagnostics burst)`);
    const u0 = all.reduce((n, c) => n + c.updates, 0);
    await Promise.all(all.map((c, i) => emitAck(c.socket, 'playback:driftReport', { driftMs: (i % 7) - 3, correctionCount: 0 })));
    await settle(all);
    const burst = all.reduce((n, c) => n + c.updates, 0) - u0;
    console.log(`        ${N} reports -> ${burst} room:update messages delivered (N^2 = ${N * N})`);
    check('diagnostics', 'diagnostics never bump playback.version', all.every((c) => c.last.playback.version === playingVersion));

    // ---------- 5. reconnect storm ----------
    const K = Math.floor(N * 0.4);
    console.log(`\n[5] Reconnect storm: ${K} participants lose network at once, auto-reconnect, re-join`);
    const victims = guests.slice(0, K);
    const before = new Map(victims.map((v) => [v, v.rejoins]));
    victims.forEach((v) => v.drop());
    await waitFor(() => victims.every((v) => v.rejoins > before.get(v)), 20000, 'all dropped clients re-joined');
    await settle(all);
    console.log(`        drop -> re-joined (loopback): ${stats(victims.map((v) => v.reconnectMs.at(-1)))}`);
    check('reconnect', 'no re-join errors', all.every((c) => c.rejoinErrors === 0));
    const sRe = checkConverged('reconnect', all, N);
    check('reconnect', 'playback untouched by churn (same version, still playing, same anchor)',
      sRe.playback.version === playingVersion && sRe.playback.status === 'playing' && sRe.playback.anchorServerTime === sPlay.playback.anchorServerTime);
    check('reconnect', `all ${N} ready again after re-confirming`, sRe.clients.every((x) => x.isReady));

    // ---------- 6. rapid seek burst ----------
    console.log(`\n[6] Host fires 20 seeks back-to-back`);
    const vSeek0 = host.last.playback.version;
    for (let i = 0; i < 20; i++) host.socket.emit('playback:seek', { positionSec: i * 3 });
    await waitFor(() => all.every((c) => c.last.playback.version >= vSeek0 + 20), 10000, 'all clients saw 20 new versions');
    await settle(all);
    const sSeek = checkConverged('seek', all, N);
    check('seek', 'every client ends on the final seek (version +20, position 57s)', sSeek.playback.version === vSeek0 + 20 && sSeek.playback.positionSec === 57);
    check('seek', 'no client ever received an older version after a newer one', all.every((c) => c.regressions === 0));

    // ---------- 7. host failover ----------
    console.log(`\n[7] Host failover: co-host first, then longest-connected`);
    const coHost = guests[K + 5]; // someone who has NOT reconnected (so not the newest)
    const promo = await emitAck(host.socket, 'room:promoteCoHost', { targetSocketId: coHost.socket.id });
    check('failover', 'host promoted a co-host', promo.ok === true);
    await settle(all);
    const pvF = host.last.playback.version;
    const oldHostId = host.socket.id;
    const exp1 = expectedHostAfterLeaving(host.last, oldHostId);
    const r0 = host.rejoins;
    host.drop();
    await waitFor(() => host.rejoins > r0, 20000, 'old host re-joined');
    await settle(all);
    const sF1 = checkConverged('failover', all, N);
    check('failover', 'co-host became host', sF1.hostId === coHost.socket.id && exp1 === coHost.socket.id);
    check('failover', 'old host came back as a participant', sF1.hostId !== host.socket.id && !sF1.clients.find((x) => x.id === host.socket.id).isCoHost);
    // second failover: no co-hosts left -> longest-connected
    const exp2 = expectedHostAfterLeaving(sF1, coHost.socket.id);
    const r1 = coHost.rejoins;
    coHost.drop();
    await waitFor(() => coHost.rejoins > r1, 20000, 'second host re-joined');
    await settle(all);
    const sF2 = checkConverged('failover', all, N);
    check('failover', 'no co-host left -> longest-connected member became host', sF2.hostId === exp2);
    check('failover', 'host changes never bumped playback.version', sF2.playback.version === pvF);

    // ---------- 8. late joiners mid-playback ----------
    console.log(`\n[8] ${LATE} late joiners arrive while playing`);
    const late = Array.from({ length: LATE }, (_, i) => makeClient(`Late${i + 1}`));
    await Promise.all(late.map((l) => l.connected()));
    const lateAcks = await Promise.all(late.map((l) => emitAck(l.socket, 'room:join', { roomCode: code, name: l.name })));
    late.forEach((l, i) => {
      l.roomCode = code;
      if (!l.last) l.last = lateAcks[i].state;
    });
    all.push(...late);
    check('late-join', 'every late joiner got the current playing state in its join ack',
      lateAcks.every((a) => a.ok && a.state.playback.status === 'playing' && a.state.playback.version === sF2.playback.version && a.state.playback.anchorServerTime === sF2.playback.anchorServerTime));
    await Promise.all(late.map((l) => emitAck(l.socket, 'track:ready', { version: up.track.version, durationSec: FAKE_DURATION_SEC })));
    await settle(all);
    checkConverged('late-join', all, N + LATE);

    // ---------- 9. random churn rounds (host may drop too) ----------
    console.log(`\n[9] 5 rounds of random churn (10 random clients drop per round, host included sometimes)`);
    const pvChurn = all[0].last.playback.version;
    for (let round = 1; round <= 5; round++) {
      const pickN = [...all].sort(() => Math.random() - 0.5).slice(0, 10);
      const b = new Map(pickN.map((p) => [p, p.rejoins]));
      pickN.forEach((p) => p.drop());
      await waitFor(() => pickN.every((p) => p.rejoins > b.get(p)), 20000, `round ${round} re-joins`);
      await settle(all);
      const fps = new Set(all.map((c) => fingerprint(c.last)));
      const s = all[0].last;
      const ok = fps.size === 1 && s.clients.length === all.length && s.clients.filter((x) => x.isHost).length === 1 && s.playback.version === pvChurn;
      check('churn', `round ${round}: converged, ${all.length} members, 1 host, playback untouched`, ok);
    }
    check('churn', 'no regressions or re-join errors anywhere', all.every((c) => c.regressions === 0 && c.rejoinErrors === 0));

    const allReconnects = all.flatMap((c) => c.reconnectMs);
    console.log(`\nTotal simulated reconnects: ${allReconnects.length}  (${stats(allReconnects)}, loopback)`);
  } catch (err) {
    check('runner', 'test ran to completion', false, err.message);
  } finally {
    all.forEach((c) => c.socket.close());
    server.kill();
    if (uploadedFile) fs.unlink(path.join(SERVER_DIR, 'uploads', uploadedFile), () => {});
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? ' - FAILURES above' : ''}`);
  process.exit(failed.length ? 1 : 0);
})();
