import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.static(join(__dirname, 'public')));

const server = createServer(app);
const wss = new WebSocketServer({ server });

// ---------- config ----------
const COLORS = ['#ff2e63','#00f5d4','#ffd23f','#9d4edd','#3a86ff','#06d6a0','#fb5607','#ff70a6',
                '#e63946','#2ec4b6','#f4a261','#8338ec','#ff006e','#3a0ca3','#06ffa5','#ffbe0b',
                '#118ab2','#ef476f','#73d2de','#c77dff'];
const SPEED_BASE = { chill: 1900, normal: 1500, brutal: 1100 };
const MAX_PLAYERS = 20;
const ROUND_GRACE = 250;   // ms padding after sweep so the last frame counts
const RESULT_PAUSE = 1600; // ms to show round results before next round

const rooms = new Map(); // code -> room

function makeCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c;
  do { c = Array.from({length:4}, ()=>chars[Math.floor(Math.random()*chars.length)]).join(''); }
  while (rooms.has(c));
  return c;
}

function send(ws, type, payload = {}) {
  if (ws.readyState === 1) ws.send(JSON.stringify({ type, ...payload }));
}

function broadcast(room, type, payload = {}) {
  for (const p of room.players.values()) send(p.ws, type, payload);
}

function publicPlayers(room) {
  return [...room.players.values()].map(p => ({
    id: p.id, name: p.name, color: p.color,
    lives: p.lives, alive: p.lives > 0, isHost: p.id === room.hostId,
    connected: p.ws.readyState === 1,
  }));
}

function lobbyState(room) {
  return {
    code: room.code,
    players: publicPlayers(room),
    hostId: room.hostId,
    cfg: room.cfg,
    phase: room.phase,
  };
}

function createRoom(hostWs) {
  const code = makeCode();
  const room = {
    code,
    players: new Map(),
    hostId: null,
    cfg: { lives: 2, speed: 'normal' },
    phase: 'lobby',          // lobby | playing | finished
    round: 0,
    duration: 0,
    zoneFrac: 0.30,
    roundData: null,
    timers: [],
  };
  rooms.set(code, room);
  return room;
}

function addPlayer(room, ws, name) {
  const id = Math.random().toString(36).slice(2, 10);
  const used = new Set([...room.players.values()].map(p => p.color));
  const color = COLORS.find(c => !used.has(c)) || COLORS[room.players.size % COLORS.length];
  const player = {
    id, ws, name: (name || 'Player').slice(0, 14),
    color, lives: room.cfg.lives,
    roundClicked: false, roundStart: 0, roundResult: null,
  };
  room.players.set(id, player);
  if (!room.hostId) room.hostId = id;
  ws.playerId = id;
  ws.roomCode = room.code;
  return player;
}

function clearTimers(room) {
  room.timers.forEach(clearTimeout);
  room.timers = [];
}

// ---------- game flow ----------
function startGame(room) {
  if (room.phase === 'playing') return;
  // reset lives for everyone present
  for (const p of room.players.values()) {
    p.lives = room.cfg.lives;
    p.roundResult = null;
  }
  room.phase = 'playing';
  room.round = 0;
  room.duration = SPEED_BASE[room.cfg.speed];
  room.zoneFrac = 0.30;
  broadcast(room, 'gameStart', { players: publicPlayers(room) });
  nextRound(room);
}

function alivePlayers(room) {
  return [...room.players.values()].filter(p => p.lives > 0);
}

function nextRound(room) {
  clearTimers(room);
  const alive = alivePlayers(room);
  if (alive.length <= 1) return finish(room);

  room.round++;
  if (room.round > 1) {
    room.duration = Math.max(420, room.duration * 0.86);
    room.zoneFrac = Math.max(0.07, room.zoneFrac * 0.86);
  }

  // one shared zone position per round (everyone faces the same challenge)
  const zw = room.zoneFrac;
  const zoneLeft = Math.random() * (1 - zw - 0.08) + 0.04;

  room.roundData = { zoneLeft, zoneWidth: zw, duration: room.duration };
  for (const p of room.players.values()) {
    p.roundClicked = false;
    p.roundResult = null;
    p.roundStart = 0;
  }

  broadcast(room, 'roundIntro', {
    round: room.round,
    players: publicPlayers(room),
    zoneLeft, zoneWidth: zw,
    duration: room.duration,
  });

  // 3-2-1 countdown handled client-side; server arms after countdown window
  const COUNTDOWN_MS = 2400;
  room.timers.push(setTimeout(() => armRound(room), COUNTDOWN_MS));
}

function armRound(room) {
  const armTime = Date.now();
  room.roundData.armTime = armTime;
  // each player's personal clock starts when THEY receive 'arm' — but we also
  // record server arm time; clicks are judged on client-reported elapsed time
  // (time between their arm receipt and their press), so latency can't penalize.
  for (const p of room.players.values()) {
    if (p.lives > 0) p.roundStart = armTime;
  }
  broadcast(room, 'arm', { duration: room.roundData.duration });

  // safety: end the round after duration + grace + generous network buffer
  const hardStop = room.roundData.duration + ROUND_GRACE + 2000;
  room.timers.push(setTimeout(() => settleRound(room), hardStop));
}

// client sends elapsed = ms between their arm-receipt and their press
function handleClick(room, player, elapsed) {
  if (room.phase !== 'playing' || !room.roundData) return;
  if (player.lives <= 0 || player.roundClicked) return;
  player.roundClicked = true;

  const { zoneLeft, zoneWidth, duration } = room.roundData;
  // marker fraction at press time, from the player's OWN elapsed clock
  const frac = Math.max(0, Math.min(1, elapsed / duration));
  const hit = frac >= zoneLeft && frac <= (zoneLeft + zoneWidth);
  const tooEarly = frac < zoneLeft;

  player.roundResult = {
    hit,
    msg: hit ? 'Nailed it!' : (tooEarly ? 'Too early!' : 'Too late!'),
    frac,
  };

  // if everyone alive has acted, settle immediately
  const pending = alivePlayers(room).filter(p => !p.roundClicked);
  if (pending.length === 0) {
    clearTimers(room);
    settleRound(room);
  }
}

function settleRound(room) {
  if (room.phase !== 'playing') return;
  clearTimers(room);
  const results = [];
  for (const p of alivePlayers(room)) {
    let res = p.roundResult;
    if (!res) { // never clicked
      res = { hit: false, msg: 'Never clicked!', frac: null };
    }
    if (!res.hit) p.lives -= 1;
    results.push({
      id: p.id, name: p.name, color: p.color,
      hit: res.hit, msg: res.msg, lives: Math.max(0, p.lives),
      eliminated: p.lives <= 0,
    });
  }

  broadcast(room, 'roundResult', {
    round: room.round,
    results,
    players: publicPlayers(room),
  });

  const remaining = alivePlayers(room);
  if (remaining.length <= 1) {
    room.timers.push(setTimeout(() => finish(room), RESULT_PAUSE));
  } else {
    room.timers.push(setTimeout(() => nextRound(room), RESULT_PAUSE));
  }
}

function finish(room) {
  clearTimers(room);
  room.phase = 'finished';
  const remaining = alivePlayers(room);
  const champ = remaining[0] || [...room.players.values()][0] || null;
  broadcast(room, 'gameOver', {
    winner: champ ? { id: champ.id, name: champ.name, color: champ.color } : null,
    players: publicPlayers(room),
  });
}

function resetToLobby(room) {
  clearTimers(room);
  room.phase = 'lobby';
  room.round = 0;
  for (const p of room.players.values()) { p.lives = room.cfg.lives; p.roundResult = null; }
  broadcast(room, 'lobby', lobbyState(room));
}

// ---------- socket handling ----------
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const t = msg.type;

    if (t === 'create') {
      const room = createRoom(ws);
      const player = addPlayer(room, ws, msg.name);
      send(ws, 'joined', { you: player.id, ...lobbyState(room) });
      broadcast(room, 'lobby', lobbyState(room));
      return;
    }

    if (t === 'join') {
      const code = (msg.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) return send(ws, 'errorMsg', { message: 'Room not found. Check the code.' });
      if (room.players.size >= MAX_PLAYERS) return send(ws, 'errorMsg', { message: 'Room is full.' });
      if (room.phase !== 'lobby') return send(ws, 'errorMsg', { message: 'That game already started.' });
      const player = addPlayer(room, ws, msg.name);
      send(ws, 'joined', { you: player.id, ...lobbyState(room) });
      broadcast(room, 'lobby', lobbyState(room));
      return;
    }

    const room = rooms.get(ws.roomCode);
    if (!room) return;
    const player = room.players.get(ws.playerId);
    if (!player) return;

    if (t === 'config' && player.id === room.hostId && room.phase === 'lobby') {
      if (msg.lives && [1,2,3].includes(msg.lives)) room.cfg.lives = msg.lives;
      if (msg.speed && SPEED_BASE[msg.speed]) room.cfg.speed = msg.speed;
      for (const p of room.players.values()) p.lives = room.cfg.lives;
      broadcast(room, 'lobby', lobbyState(room));
    }

    if (t === 'start' && player.id === room.hostId && room.phase === 'lobby') {
      if (room.players.size >= 2) startGame(room);
      else send(ws, 'errorMsg', { message: 'Need at least 2 players to start.' });
    }

    if (t === 'click') {
      handleClick(room, player, Number(msg.elapsed) || 0);
    }

    if (t === 'playAgain' && player.id === room.hostId && room.phase === 'finished') {
      resetToLobby(room);
    }
  });

  ws.on('close', () => {
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    const player = room.players.get(ws.playerId);
    if (!player) return;
    room.players.delete(ws.playerId);

    if (room.players.size === 0) {
      clearTimers(room);
      rooms.delete(room.code);
      return;
    }
    // reassign host if needed
    if (room.hostId === ws.playerId) {
      room.hostId = [...room.players.keys()][0];
    }
    // if a game is in progress and this drop leaves <=1 alive, end it
    if (room.phase === 'playing' && alivePlayers(room).length <= 1) {
      finish(room);
    } else if (room.phase === 'lobby') {
      broadcast(room, 'lobby', lobbyState(room));
    } else {
      broadcast(room, 'playerLeft', { players: publicPlayers(room), hostId: room.hostId });
    }
  });
});

// keepalive ping (Render/free hosts drop idle sockets)
setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  });
}, 30000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Reaction Royale Live running on :${PORT}`));
