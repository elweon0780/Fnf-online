// VersusNet lobby API (Node.js 18+, no external packages).
// Render: Build command = echo "No build required"; Start command = node server.js
"use strict";
const http = require("node:http");
const crypto = require("node:crypto");
const PORT = Number(process.env.PORT || 8080);
const rooms = new Map();
const ROOM_TTL_MS = 90_000;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_EVENTS = 2048;
const MAX_WAIT_MS = 20_000;
const waiters = new Map();
const SONG_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type"
  });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("request too large"), { status: 413 }));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error("invalid JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}
function makeCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do { code = Array.from(crypto.randomBytes(6), b => alphabet[b % alphabet.length]).join(""); }
  while (rooms.has(code));
  return code;
}
function makeToken() { return crypto.randomBytes(24).toString("hex"); }
function cleanName(value) {
  const name = String(value || "Player").replace(/[<>\r\n]/g, "").trim().slice(0, 20);
  return name || "Player";
}
function cleanSong(value) { const id = String(value || "").trim(); return SONG_ID.test(id) ? id.toLowerCase() : ""; }
function cleanChartId(value, fallback) { const id = String(value || "").trim(); return /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(id) ? id.toLowerCase() : fallback; }
function passwordRecord(value) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, hash: crypto.scryptSync(String(value), salt, 32).toString("hex") };
}
function passwordMatches(record, value) {
  if (!record) return true;
  const candidate = crypto.scryptSync(String(value || ""), record.salt, 32);
  const expected = Buffer.from(record.hash, "hex");
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}
function findPlayer(room, token) { return room.players.find(player => player.token === token); }
function publicRoom(room) {
  return { code: room.code, host: room.players[0]?.name || "Player", players: room.players.length,
    hostRole: room.players[0]?.role || "bf", visibility: room.visibility, song: room.song, phase: room.phase, created: room.created };
}
function advancePhase(room) {
  if (room.phase === "starting" && Date.now() >= room.startAt) room.phase = "playing";
}
function scheduleWake(room, except) {
  if (!waiters.has(room.code)) return;
  if (room.wakeQueued) { if (room.wakeExcept !== except) room.wakeExcept = null; return; }
  room.wakeQueued = true;
  room.wakeExcept = except || null;
  setImmediate(() => {
    room.wakeQueued = false;
    const skip = room.wakeExcept;
    room.wakeExcept = null;
    const set = waiters.get(room.code);
    if (!set) return;
    for (const w of [...set]) if (w.player !== skip) w.finish();
  });
}
function holdPoll(req, res, room, player, since, waitMs) {
  const set = waiters.get(room.code) || new Set();
  waiters.set(room.code, set);
  const w = { player, since, code: room.code, timer: null, done: false };
  const cleanup = () => {
    clearTimeout(w.timer);
    set.delete(w);
    if (!set.size && waiters.get(w.code) === set) waiters.delete(w.code);
  };
  w.finish = () => {
    if (w.done) return;
    w.done = true;
    cleanup();
    if (res.writableEnded || res.destroyed) return;
    const current = rooms.get(w.code);
    if (!current) return send(res, 404, { error: "la sala no existe o expiró" });
    if (!current.players.includes(player)) return send(res, 403, { error: "token de jugador inválido" });
    player.seen = Date.now();
    advancePhase(current);
    send(res, 200, roomSnapshot(current, player, w.since));
  };
  set.add(w);
  res.on("close", () => { w.done = true; cleanup(); });
  w.timer = setTimeout(w.finish, waitMs);
}
function pushEvent(room, player, kind, payload) {
  const event = { seq: ++room.seq, from: player?.token || "server", kind, payload, at: Date.now() };
  room.events.push(event);
  if (room.events.length > MAX_EVENTS) room.events.splice(0, room.events.length - MAX_EVENTS);
  scheduleWake(room, player);
  return event;
}
function compareResult(a, b) {
  if (a.score !== b.score) return a.score > b.score ? 1 : -1;
  if (a.rating !== b.rating) return a.rating > b.rating ? 1 : -1;
  if (a.misses !== b.misses) return a.misses < b.misses ? 1 : -1;
  return 0;
}
function applySharedHealth(room, player, kind) {
  const hitStep = 0.012;
  const missStep = 0.045;
  const roleDirection = player.role === "bf" ? 1 : -1;
  const noteDirection = kind === "note_hit" ? 1 : -1;
  room.sharedHealth = Math.max(0, Math.min(2, room.sharedHealth + roleDirection * noteDirection * (kind === "note_hit" ? hitStep : missStep)));
  for (const current of room.players) current.health = room.sharedHealth;
}
function updatePlayerScore(player, payload) {
  player.score = Math.max(0, Math.min(2_000_000_000, Math.floor(Number(payload.score) || 0)));
  player.combo = Math.max(0, Math.min(10_000_000, Math.floor(Number(payload.combo) || 0)));
  player.maxCombo = Math.max(player.combo, Math.min(10_000_000, Math.floor(Number(payload.maxCombo) || player.combo)));
  player.misses = Math.max(0, Math.min(10_000_000, Math.floor(Number(payload.misses) || 0)));
  player.rating = Math.max(0, Math.min(100, Number(payload.rating) || 0));
}
function applyGameplayBatch(room, player, entries) {
  if (!Array.isArray(entries) || entries.length > 64) return false;
  if (!["starting", "playing"].includes(room.phase)) return true;
  if (!player.noteEventIds) player.noteEventIds = new Set();
  for (const entry of entries) {
    const kind = String(entry?.kind || "");
    const payload = entry?.payload && typeof entry.payload === "object" ? entry.payload : {};
    if (kind === "score") { updatePlayerScore(player, payload); scheduleWake(room, player); continue; }
    if (kind !== "note_hit" && kind !== "note_miss") continue;
    if (payload.role !== player.role) continue;
    const time = Number(payload.time);
    const direction = Number(payload.direction);
    if (!Number.isFinite(time) || time < 0 || time > 10_000_000 || !Number.isInteger(direction) || direction < 0 || direction > 3) continue;
    const id = String(entry.id || "").slice(0, 96);
    if (id && player.noteEventIds.has(id)) continue;
    if (id) {
      if (player.noteEventIds.size >= 10_000) player.noteEventIds.delete(player.noteEventIds.values().next().value);
      player.noteEventIds.add(id);
    }
    const note = { time: Math.round(time), direction, role: player.role };
    applySharedHealth(room, player, kind);
    pushEvent(room, player, kind, note);
  }
  return true;
}
function roomSnapshot(room, player, since) {
  const opponent = room.players.find(other => other !== player);
  return { code: room.code, seq: room.seq, visibility: room.visibility, song: room.song, difficulty: room.difficulty,
    variation: room.variation, phase: room.phase, startAt: room.startAt, sharedHealth: room.sharedHealth, serverNow: Date.now(),
    self: { name: player.name, host: player === room.players[0], role: player.role, ready: player.ready, loaded: player.loaded,
      songVote: player.songVote, score: player.score, combo: player.combo, maxCombo: player.maxCombo, misses: player.misses,
      rating: player.rating, health: player.health, result: player.result },
    opponent: opponent ? { name: opponent.name, role: opponent.role, ready: opponent.ready, loaded: opponent.loaded,
      songVote: opponent.songVote, score: opponent.score, combo: opponent.combo, maxCombo: opponent.maxCombo, misses: opponent.misses,
      rating: opponent.rating, health: opponent.health, result: opponent.result } : null,
    events: room.events.filter(event => event.seq > since && event.from !== player.token)
      .map(({ seq, kind, payload, at }) => ({ seq, kind, payload, at })) };
}

async function handler(req, res) {
  try {
    if (req.method === "OPTIONS") return send(res, 200, { ok: true });
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/" && req.method === "GET") {
      const page = `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VersusNet</title><style>body{font:16px system-ui;background:#10101c;color:#f6f4ff;max-width:720px;margin:12vh auto;padding:24px}h1{color:#80ffb1}a{color:#80ffb1}</style><h1>VersusNet</h1><p>Servidor de salas 1 vs 1</p><p id="state">Revisando…</p><script>fetch('/health').then(r=>r.json()).then(x=>document.querySelector('#state').textContent=x.ok?'Servidor en línea':'Servidor no disponible').catch(()=>document.querySelector('#state').textContent='Sin conexión');</script></html>`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end(page);
    }
    if (url.pathname === "/health" && req.method === "GET") return send(res, 200, { ok: true, apiVersion: 9 });

    if (url.pathname === "/v1/rooms" && req.method === "GET") {
      const list = [...rooms.values()].filter(room => room.visibility === "public" && room.players.length < 2 &&
        ["waiting", "voting", "song_select", "results"].includes(room.phase))
        .sort((a, b) => a.created - b.created).map(publicRoom);
      return send(res, 200, { apiVersion: 9, rooms: list });
    }
    if (url.pathname === "/v1/rooms" && req.method === "POST") {
      const body = await readJson(req);
      const visibility = body.visibility === "private" ? "private" : "public";
      const password = String(body.password || "");
      if (visibility === "private" && (password.length < 4 || password.length > 24))
        return send(res, 400, { error: "La contraseña privada debe tener entre 4 y 24 caracteres" });
      const code = makeCode();
      const host = { token: makeToken(), name: cleanName(body.name), role: "bf", seen: Date.now(), ready: false, loaded: false, songVote: null, score: 0, combo: 0, maxCombo: 0, misses: 0, rating: 0, health: 1, result: null };
      const room = { code, visibility, password: visibility === "private" ? passwordRecord(password) : null,
        players: [host], song: null, difficulty: "normal", variation: "default", phase: "waiting", startAt: 0, sharedHealth: 1, events: [], chatHistory: [], seq: 0, created: Date.now() };
      rooms.set(code, room);
      return send(res, 201, { code, token: host.token, player: 1, role: host.role, visibility });
    }

    const parts = url.pathname.split("/");
    const code = parts[3] || "";
    const action = parts[4] || "";
    if (parts.length !== 5 || parts[1] !== "v1" || parts[2] !== "rooms" || !/^[A-Z0-9]{4,8}$/.test(code) || !["join", "poll", "sync", "events", "leave", "state"].includes(action))
      return send(res, 404, { error: "ruta no encontrada" });
    const room = rooms.get(code);
    if (!room) return send(res, 404, { error: "la sala no existe o expiró" });

    if (action === "join" && req.method === "POST") {
      const body = await readJson(req);
      if (room.players.length >= 2) return send(res, 409, { error: "la sala está llena" });
      if (!passwordMatches(room.password, body.password)) return send(res, 403, { error: "contraseña incorrecta" });
      const hostRole = room.players[0]?.role || "bf";
      const player = { token: makeToken(), name: cleanName(body.name), role: hostRole === "bf" ? "opponent" : "bf", seen: Date.now(), ready: false, loaded: false, songVote: null, score: 0, combo: 0, maxCombo: 0, misses: 0, rating: 0, health: 1, result: null };
      room.players.push(player);
      pushEvent(room, player, "player_joined", { name: player.name });
      return send(res, 200, { code, token: player.token, player: 2, role: player.role, host: room.players[0].name, song: room.song, difficulty: room.difficulty, variation: room.variation, phase: room.phase, seq: room.seq, chatHistory: room.chatHistory });
    }

    if (action === "poll" && req.method === "GET") {
      const player = findPlayer(room, url.searchParams.get("token"));
      if (!player) return send(res, 403, { error: "token de jugador inválido" });
      player.seen = Date.now();
      advancePhase(room);
      const since = Number(url.searchParams.get("since") || 0);
      let waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Number(url.searchParams.get("wait") || 0) || 0));
      if (waitMs > 0) {
        const snap = roomSnapshot(room, player, since);
        if (snap.events.length > 0) return send(res, 200, snap);
        if (room.phase === "starting") waitMs = Math.min(waitMs, Math.max(30, room.startAt - Date.now() + 30));
        return holdPoll(req, res, room, player, since, waitMs);
      }
      return send(res, 200, roomSnapshot(room, player, since));
    }

    if (action === "sync" && req.method === "POST") {
      const body = await readJson(req);
      const player = findPlayer(room, body.token);
      if (!player) return send(res, 403, { error: "token de jugador inválido" });
      player.seen = Date.now();
      if (room.phase === "starting" && Date.now() >= room.startAt) room.phase = "playing";
      if (Array.isArray(body.events) && body.events.length > 64)
        return send(res, 400, { error: "lote de sincronización demasiado grande" });
      applyGameplayBatch(room, player, body.events || []);
      return send(res, 200, roomSnapshot(room, player, Number(body.since) || 0));
    }

    if (action === "state" && req.method === "GET") {
      const player = findPlayer(room, url.searchParams.get("token"));
      if (!player) return send(res, 403, { error: "token de jugador inválido" });
      player.seen = Date.now();
      return send(res, 200, { room: publicRoom(room), players: room.players.map(p => ({ name: p.name, ready: p.ready, score: p.score, misses: p.misses, rating: p.rating })) });
    }

    if (action === "events" && req.method === "POST") {
      const body = await readJson(req);
      const player = findPlayer(room, body.token);
      if (!player) return send(res, 403, { error: "token de jugador inválido" });
      player.seen = Date.now();
      const kind = String(body.kind || "");
      const payload = body.payload && typeof body.payload === "object" ? body.payload : {};
      if (kind === "song_select") {
        if (player !== room.players[0]) return send(res, 403, { error: "solo el creador de la sala elige la canción" });
        if (["loading", "starting", "playing"].includes(room.phase)) return send(res, 409, { error: "la canción no se puede cambiar durante la partida" });
        const song = cleanSong(payload.song);
        if (!song) return send(res, 400, { error: "canción inválida" });
        room.song = song;
        room.difficulty = cleanChartId(payload.difficulty, "normal");
        room.variation = cleanChartId(payload.variation, "default");
        room.phase = "song_select";
        room.startAt = 0;
        room.sharedHealth = 1;
        for (const p of room.players) { p.ready = false; p.loaded = false; p.result = null; p.songVote = song; p.health = 1; }
      } else if (kind === "ready") {
        if (!room.song || room.players.length < 2) return send(res, 409, { error: "se necesita rival y canción" });
        if (room.phase !== "song_select") return send(res, 409, { error: "la sala ya está cargando o jugando" });
        player.ready = !!payload.ready;
        if (room.players.length === 2 && room.players.every(p => p.ready)) {
          room.phase = "loading";
          room.startAt = 0;
          room.sharedHealth = 1;
          for (const p of room.players) { p.loaded = false; p.score = 0; p.combo = 0; p.maxCombo = 0; p.misses = 0; p.rating = 0; p.health = 1; p.result = null; }
          pushEvent(room, null, "match_prepare", { song: room.song, difficulty: room.difficulty, variation: room.variation });
        }
      } else if (kind === "loaded") {
        if (room.phase !== "loading") return send(res, 409, { error: "la sala no está esperando cargas" });
        player.loaded = true;
        if (room.players.length === 2 && room.players.every(p => p.loaded)) {
          room.phase = "starting";
          room.startAt = Date.now() + 10_000;
          pushEvent(room, null, "match_start", { song: room.song, difficulty: room.difficulty, variation: room.variation, startAt: room.startAt });
        }
      } else if (kind === "host_enter") {
        if (player !== room.players[0]) return send(res, 403, { error: "solo el creador puede iniciar la canción seleccionada" });
        if (room.players.length !== 2) return send(res, 409, { error: "esperando al rival antes de iniciar" });
        if (["waiting", "voting"].includes(room.phase)) {
          const picked = cleanSong(payload.song);
          if (!picked) return send(res, 400, { error: "canción inválida" });
          room.song = picked;
          room.difficulty = cleanChartId(payload.difficulty, "normal");
          room.variation = cleanChartId(payload.variation, "default");
          room.phase = "song_select";
          for (const p of room.players) p.songVote = picked;
        }
        if (room.phase !== "song_select" || !room.song) return send(res, 409, { error: "primero elige una canción en la sala" });
        if (cleanSong(payload.song) !== room.song) return send(res, 409, { error: "entraste a otra canción; inicia la seleccionada por la sala" });
        room.phase = "loading";
        room.startAt = 0;
          room.sharedHealth = 1;
        for (const p of room.players) {
          p.loaded = false; p.ready = false; p.result = null;
          p.score = 0; p.combo = 0; p.maxCombo = 0; p.misses = 0; p.rating = 0; p.health = 1;
        }
        player.loaded = true;
        pushEvent(room, player, "host_enter", { song: room.song, difficulty: room.difficulty, variation: room.variation });
        return send(res, 200, { ok: true, seq: room.seq, phase: room.phase, song: room.song, difficulty: room.difficulty, variation: room.variation });
      } else if (kind === "note_miss" || kind === "note_hit") {
        if (!["starting", "playing"].includes(room.phase)) return send(res, 409, { error: "la partida no está en curso" });
        if (payload.role !== player.role) return send(res, 403, { error: "la nota no corresponde al rol del jugador" });
        const noteTime = Number(payload.time);
        const direction = Number(payload.direction);
        if (!Number.isFinite(noteTime) || noteTime < 0 || noteTime > 10_000_000 || !Number.isInteger(direction) || direction < 0 || direction > 3)
          return send(res, 400, { error: "datos de nota inválidos" });
        payload.time = Math.round(noteTime);
        payload.direction = direction;
        payload.role = player.role;
        applySharedHealth(room, player, kind);
      } else if (kind === "batch") {
        if (!applyGameplayBatch(room, player, payload.events)) return send(res, 400, { error: "lote de notas inválido" });
        return send(res, 200, { ok: true, seq: room.seq, phase: room.phase, song: room.song, difficulty: room.difficulty, variation: room.variation, sharedHealth: room.sharedHealth });
      } else if (kind === "score") {
        updatePlayerScore(player, payload);
      } else if (kind === "match_result") {
        if (!["starting", "playing"].includes(room.phase)) return send(res, 409, { error: "la partida no está en curso" });
        player.result = { score: Math.max(0, Math.floor(Number(payload.score) || 0)),
          combo: Math.max(0, Math.floor(Number(payload.combo) || 0)), maxCombo: Math.max(0, Math.floor(Number(payload.maxCombo) || 0)),
          misses: Math.max(0, Math.floor(Number(payload.misses) || 0)), rating: Math.max(0, Math.min(100, Number(payload.rating) || 0)) };
        player.score = player.result.score; player.combo = player.result.combo; player.maxCombo = player.result.maxCombo;
        player.misses = player.result.misses; player.rating = player.result.rating;
        if (room.players.length === 2 && room.players.every(p => p.result)) {
          const [a, b] = room.players;
          const cmp = compareResult(a.result, b.result);
          const winner = cmp === 0 ? null : (cmp > 0 ? a : b);
          room.phase = "results";
          pushEvent(room, null, "final_result", { winner: winner?.name || "Empate", winnerToken: winner?.token || null,
            players: room.players.map(p => ({ name: p.name, role: p.role, score: p.result.score, combo: p.result.combo, maxCombo: p.result.maxCombo, misses: p.result.misses, rating: p.result.rating })) });
        }
      } else if (kind === "forfeit") {
        if (!["starting", "playing"].includes(room.phase)) return send(res, 409, { error: "no hay una partida en curso" });
        const losingRole = room.sharedHealth <= 0 ? "bf" : (room.sharedHealth >= 2 ? "opponent" : player.role);
        const loser = room.players.find(current => current.role === losingRole) || player;
        const rival = room.players.find(other => other !== loser);
        room.phase = "song_select";
        room.startAt = 0;
        room.sharedHealth = 1;
        for (const p of room.players) {
          p.ready = false; p.loaded = false; p.result = null;
          p.score = 0; p.combo = 0; p.maxCombo = 0; p.misses = 0; p.rating = 0; p.health = 1;
        }
        pushEvent(room, player, "match_abort", { reason: "death", loser: loser.name, loserRole: loser.role,
          winner: rival?.name || "", nextPhase: room.phase });
      } else if (kind === "chat") {
        payload.text = String(payload.text || "").replace(/[<>]/g, "").split(String.fromCharCode(10)).join("").split(String.fromCharCode(13)).join("").slice(0, 180);
        if (!payload.text.trim()) return send(res, 400, { error: "el mensaje está vacío" });
        payload.name = player.name;
        room.chatHistory.push({ name: player.name, text: payload.text, at: Date.now() });
        if (room.chatHistory.length > 8) room.chatHistory.shift();
      } else if (kind === "select_side") {
        if (payload.side !== "bf" && payload.side !== "opponent") return send(res, 400, { error: "lado inválido" });
        if (["loading", "starting", "playing"].includes(room.phase)) return send(res, 409, { error: "el lado no se puede cambiar durante la partida" });
        const rival = room.players.find(other => other !== player);
        player.role = payload.side;
        if (rival) rival.role = payload.side === "bf" ? "opponent" : "bf";
        player.ready = false;
        if (rival) rival.ready = false;
        payload.side = player.role;
        payload.rivalSide = rival?.role || null;
      } else return send(res, 400, { error: "evento desconocido" });

      const event = pushEvent(room, player, kind, payload);
      return send(res, 200, { ok: true, seq: event.seq, phase: room.phase, song: room.song, difficulty: room.difficulty, variation: room.variation });
    }

    if (action === "leave" && req.method === "POST") {
      const body = await readJson(req);
      const player = findPlayer(room, body.token);
      if (!player) return send(res, 403, { error: "token de jugador inválido" });
      const wasInMatch = ["loading", "starting", "playing"].includes(room.phase);
      room.players = room.players.filter(p => p !== player);
      if (wasInMatch) pushEvent(room, null, "match_abort", { reason: "player_left", loser: player.name,
        winner: room.players[0]?.name || "", nextPhase: "waiting" });
      pushEvent(room, null, "player_left", { name: player.name });
      if (room.players.length === 0) rooms.delete(code);
      else {
          room.phase = "waiting"; room.song = null; room.startAt = 0;
           room.sharedHealth = 1;
          room.players[0].role = "bf"; room.players[0].ready = false; room.players[0].loaded = false; room.players[0].result = null; room.players[0].songVote = null;
      }
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: "método no permitido" });
  } catch (error) {
    if (!res.headersSent) send(res, error.status || 500, { error: error.status ? error.message : "error interno" });
    else res.destroy();
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const expired = room.players.filter(player => now - player.seen >= ROOM_TTL_MS);
    const wasInMatch = ["loading", "starting", "playing"].includes(room.phase);
    room.players = room.players.filter(player => now - player.seen < ROOM_TTL_MS);
    if (expired.length > 0 && room.players.length > 0 && wasInMatch) {
      pushEvent(room, null, "match_abort", { reason: "player_left", loser: expired[0].name,
        winner: room.players[0].name, nextPhase: "waiting" });
    }
    if (room.players.length === 0 || now - room.created > 6 * 60 * 60 * 1000) rooms.delete(code);
    else if (room.players.length === 1 && room.phase !== "waiting") {
      room.phase = "waiting"; room.song = null; room.startAt = 0;
      room.sharedHealth = 1;
      room.players[0].role = "bf"; room.players[0].ready = false; room.players[0].loaded = false; room.players[0].result = null; room.players[0].songVote = null;
    }
    else if (room.phase === "starting" && now >= room.startAt) room.phase = "playing";
  }
}, 15_000).unref();
const server = http.createServer(handler);
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.on("connection", socket => socket.setNoDelay(true));
server.listen(PORT, "0.0.0.0", () => console.log("VersusNet lobby listening on " + PORT));
