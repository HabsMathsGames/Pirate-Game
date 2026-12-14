// Pirate Treasure Game — realtime server
// Serves the static client and relays game events over WebSockets.
// No accounts or logins required for teachers or students.

const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;

const SQUARES = [
  "Rob someone's point",
  "Attack a player, set their points to 0",
  "Present, Give someone 1000 points",
  "Present, Give someone 1000 points",
  "Swap scores with someone",
  "Swap scores with someone",
  "Choose next square",
  "Shield - Block a bad",
  "Mirror - Reflect a bad",
  "Bomb - Your score goes to 0",
  "x2 - Double your score",
  "Bank - Bank your score",
  "5000 Points",
  "3000 Points",
  "1000 Points",
  "1000 Points",
  "1000 Points",
  "1000 Points",
  "1000 Points",
  "1000 Points",
  "1000 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "250 Points",
  "Q - Question from the Teacher, First answer gets a bonus!",
  "Q - Question from the Teacher, First answer gets a bonus!"
];

// Every board holds exactly these pieces. In "build" mode a student's layout
// must use each of them once, so this sorted copy is used to check it.
const SORTED_PIECES = SQUARES.slice().sort();
function isValidBoard(arr) {
  if (!Array.isArray(arr) || arr.length !== SQUARES.length) return false;
  if (!arr.every(s => typeof s === 'string')) return false;
  const sorted = arr.slice().sort();
  return sorted.every((s, i) => s === SORTED_PIECES[i]);
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const GRID_COLS = 6;
const TRANSFER_AMOUNT = 2000;

function indexToCoord(i) {
  const x = i % GRID_COLS;
  const row = Math.floor(i / GRID_COLS);
  const y = (GRID_COLS - 1) - row;
  return { x, y };
}

function isPointsSquare(text) {
  return /^\d+\s*points$/i.test(text.trim());
}
function pointsValue(text) {
  const m = text.match(/\d+/);
  return m ? parseInt(m[0], 10) : 0;
}

// Classifies a square for Automatic mode. "points"/"bank"/"x2"/"bomb"/
// "shield"/"mirror" apply themselves automatically to the flipping student.
// Everything else ("manual") needs the teacher to apply an effect via the
// scoreboard controls, since it involves choosing another player.
function classifySquare(text) {
  if (isPointsSquare(text)) return { kind: 'points', amount: pointsValue(text) };
  const t = text.toLowerCase();
  if (t.includes('bank')) return { kind: 'bank' };
  if (t.includes('x2') || t.includes('double')) return { kind: 'x2' };
  if (t.includes('bomb')) return { kind: 'bomb' };
  if (t.includes('shield')) return { kind: 'shield' };
  if (t.includes('mirror')) return { kind: 'mirror' };
  return { kind: 'manual' };
}

// code -> { players: Map<id, {name, squares, revealed: Map<index,{ts}>}>, sockets: Set<ws> }
const rooms = new Map();

function generateCode() {
  let code;
  do {
    code = String(Math.floor(10000000 + Math.random() * 90000000));
  } while (rooms.has(code));
  return code;
}

function send(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function broadcastToTeachers(room, obj) {
  for (const s of room.sockets) {
    if (s.role === 'teacher') send(s, obj);
  }
}

// Pushes a player's current stats to the teacher dashboard (always) and to
// that student's own screen (only in Automatic mode — in Manual mode the
// scoring still runs, but students track their own score by hand instead).
function sendPlayerUpdate(room, playerId) {
  const player = room.players.get(playerId);
  if (!player) return;

  broadcastToTeachers(room, {
    type: 'player_update',
    playerId,
    name: player.name,
    score: player.score,
    bank: player.bank,
    shields: player.shields,
    mirrors: player.mirrors,
    ready: player.ready
  });

  if (room.mode !== 'automatic') return;

  for (const s of room.sockets) {
    if (s.role === 'student' && s.playerId === playerId) {
      send(s, {
        type: 'score_update',
        score: player.score,
        bank: player.bank,
        shields: player.shields,
        mirrors: player.mirrors
      });
      break;
    }
  }
}

// ---------------- static file server ----------------
const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css'
};

const PUBLIC_DIR = path.join(__dirname, 'public');

const server = http.createServer((req, res) => {
  // Only serve files inside public/: ignore any query string, and refuse
  // paths like /../server.js that try to climb out of the folder.
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); } catch (e) { urlPath = ''; }
  if (urlPath === '/' || urlPath === '') urlPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------------- websocket handling ----------------
const wss = new WebSocket.Server({ server });

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch (e) { return; }
    handleMessage(ws, data);
  });
  ws.on('close', () => handleDisconnect(ws));
});

function handleMessage(ws, data) {
  switch (data.type) {

    case 'create_game': {
      // If this teacher socket already had a game running, tear it down first —
      // otherwise old students keep broadcasting into the new room's data.
      const oldRoom = rooms.get(ws.roomCode);
      if (oldRoom && ws.role === 'teacher') {
        for (const s of oldRoom.sockets) {
          if (s !== ws) send(s, { type: 'game_ended' });
        }
        rooms.delete(ws.roomCode);
      }

      const code = generateCode();
      const mode = data.mode === 'automatic' ? 'automatic' : 'manual';
      // 'random': each student gets a shuffled board (the original game).
      // 'build': each student arranges their own board, then locks it in.
      // Build games start paused so nobody flips before the class is ready.
      const boardSetup = data.boardSetup === 'build' ? 'build' : 'random';
      const room = {
        players: new Map(),
        sockets: new Set([ws]),
        paused: boardSetup === 'build',
        mode,
        boardSetup,
        // fog: students don't see the reminders of their own built layout.
        // guardrails: students can only flip the square the teacher has called.
        fog: !!data.fog,
        guardrails: !!data.guardrails,
        activeIndex: null
      };
      rooms.set(code, room);
      ws.roomCode = code;
      ws.role = 'teacher';
      send(ws, {
        type: 'game_created', code, mode, boardSetup, paused: room.paused,
        fog: room.fog, guardrails: room.guardrails, activeIndex: room.activeIndex
      });
      break;
    }

    case 'end_game': {
      // Teacher pressed New Game: send everyone back to the join screen.
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'teacher') return;
      endRoom(ws.roomCode, ws);
      ws.roomCode = null;
      break;
    }

    case 'join_game': {
      const room = rooms.get(data.code);
      if (!room) {
        send(ws, { type: 'error', message: 'Game not found. Check the code with your teacher.' });
        return;
      }
      const name = (data.name || 'Player').slice(0, 24);
      const playerId = Math.random().toString(36).slice(2, 10);
      // Each student gets their own independent board. In build mode it stays
      // empty (null) until the student locks in their own layout.
      const building = room.boardSetup === 'build';
      const squares = building ? null : shuffle(SQUARES);

      room.players.set(playerId, {
        name, squares, revealed: new Map(),
        score: 0, bank: 0, shields: 0, mirrors: 0,
        ready: !building
      });
      room.sockets.add(ws);
      ws.roomCode = data.code;
      ws.role = 'student';
      ws.playerId = playerId;
      ws.playerName = name;

      send(ws, {
        type: 'joined', code: data.code, squares, name,
        paused: room.paused, mode: room.mode,
        boardSetup: room.boardSetup,
        fog: room.fog,
        guardrails: room.guardrails,
        pieces: building ? SQUARES : undefined,
        score: 0, bank: 0, shields: 0, mirrors: 0
      });
      broadcastToTeachers(room, {
        type: 'player_joined', name, playerId,
        score: 0, bank: 0, shields: 0, mirrors: 0,
        ready: !building
      });
      break;
    }

    case 'commit_board': {
      // A student in a build game locks in their layout. It can't be changed
      // afterwards, so only a complete board with exactly the right pieces is accepted.
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'student' || room.boardSetup !== 'build') return;
      const player = room.players.get(ws.playerId);
      if (!player || player.ready) return;
      if (!isValidBoard(data.squares)) {
        send(ws, { type: 'board_rejected', message: 'That board is missing pieces or has extras. Place every piece once.' });
        return;
      }
      player.squares = data.squares.slice();
      player.ready = true;
      send(ws, { type: 'board_locked', squares: player.squares });
      sendPlayerUpdate(room, ws.playerId);
      break;
    }

    case 'flip_square': {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'student') return;
      const idx = data.index;
      if (room.paused) {
        send(ws, { type: 'flip_rejected', reason: 'paused', index: idx });
        return;
      }
      const player = room.players.get(ws.playerId);
      if (!player) return;
      if (!player.squares) {
        send(ws, { type: 'flip_rejected', reason: 'not_ready', index: idx });
        return;
      }

      if (typeof idx !== 'number' || idx < 0 || idx >= player.squares.length) return;

      // Guardrails: only the square the teacher has called can be flipped.
      if (room.guardrails && !player.revealed.has(idx)) {
        if (room.activeIndex === null) {
          send(ws, { type: 'flip_rejected', reason: 'no_call', index: idx });
          return;
        }
        if (idx !== room.activeIndex) {
          send(ws, { type: 'flip_rejected', reason: 'wrong_square', index: idx });
          return;
        }
      }

      if (player.revealed.has(idx)) {
        // Same student re-clicking their own already-flipped square — just
        // re-confirm it rather than treating it as an error.
        const existing = player.revealed.get(idx);
        send(ws, { type: 'revealed', index: idx, ts: existing.ts });
        return;
      }

      const ts = Date.now();
      player.revealed.set(idx, { ts });
      send(ws, { type: 'revealed', index: idx, ts });

      const text = player.squares[idx];

      const cls = classifySquare(text);
      switch (cls.kind) {
        case 'points': player.score += cls.amount; break;
        case 'bank': player.bank += player.score; player.score = 0; break;
        case 'x2': player.score *= 2; break;
        case 'bomb': player.score = 0; break;
        case 'shield': player.shields += 1; break;
        case 'mirror': player.mirrors += 1; break;
        default: break; // 'manual' squares need a teacher-applied effect
      }
      sendPlayerUpdate(room, ws.playerId);

      const { x, y } = indexToCoord(idx);
      broadcastToTeachers(room, {
        type: 'student_revealed',
        name: player.name,
        playerId: ws.playerId,
        index: idx,
        x, y,
        text,
        ts
      });
      break;
    }

    case 'toggle_pause': {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'teacher') return;
      room.paused = !room.paused;
      for (const s of room.sockets) {
        send(s, { type: 'pause_state', paused: room.paused });
      }
      break;
    }

    case 'set_options': {
      // Teacher turns Fog / Guardrails on or off during a game.
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'teacher') return;
      if (typeof data.fog === 'boolean') room.fog = data.fog;
      if (typeof data.guardrails === 'boolean') room.guardrails = data.guardrails;
      for (const s of room.sockets) {
        send(s, { type: 'options', fog: room.fog, guardrails: room.guardrails });
      }
      break;
    }

    case 'set_active_square': {
      // Teacher calls a square. Only teachers are told which one it is, so
      // students still have to listen for the coordinate.
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'teacher') return;
      const idx = data.index;
      if (idx !== null && (typeof idx !== 'number' || idx < 0 || idx >= SQUARES.length)) return;
      room.activeIndex = idx;
      broadcastToTeachers(room, { type: 'active_square', index: idx });
      break;
    }

    case 'set_score_zero': {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'teacher') return;
      const player = room.players.get(data.playerId);
      if (!player) return;
      player.score = 0;
      sendPlayerUpdate(room, data.playerId);
      break;
    }

    case 'adjust_score': {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'teacher') return;
      const player = room.players.get(data.playerId);
      if (!player) return;
      const delta = data.amount === -TRANSFER_AMOUNT ? -TRANSFER_AMOUNT : TRANSFER_AMOUNT;
      player.score = Math.max(0, player.score + delta);
      sendPlayerUpdate(room, data.playerId);
      break;
    }

    case 'swap_scores': {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'teacher') return;
      const a = room.players.get(data.playerIdA);
      const b = room.players.get(data.playerIdB);
      if (!a || !b || data.playerIdA === data.playerIdB) return;
      const tmp = a.score;
      a.score = b.score;
      b.score = tmp;
      sendPlayerUpdate(room, data.playerIdA);
      sendPlayerUpdate(room, data.playerIdB);
      break;
    }

    case 'clear_shield': {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'teacher') return;
      const player = room.players.get(data.playerId);
      if (!player || player.shields <= 0) return;
      player.shields -= 1;
      sendPlayerUpdate(room, data.playerId);
      break;
    }

    case 'clear_mirror': {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'teacher') return;
      const player = room.players.get(data.playerId);
      if (!player || player.mirrors <= 0) return;
      player.mirrors -= 1;
      sendPlayerUpdate(room, data.playerId);
      break;
    }

    default:
      break;
  }
}

// Ends a game: tells everyone else in it, then forgets it.
function endRoom(code, except) {
  const room = rooms.get(code);
  if (!room) return;
  for (const s of room.sockets) {
    if (s !== except && s.role === 'student') send(s, { type: 'game_ended' });
  }
  rooms.delete(code);
}

function handleDisconnect(ws) {
  const room = rooms.get(ws.roomCode);
  if (!room) return;
  room.sockets.delete(ws);

  // The teacher's dashboard can't reattach to a game, so if the teacher drops
  // out, end the game rather than leave the class stuck in it.
  if (ws.role === 'teacher') {
    endRoom(ws.roomCode, ws);
    return;
  }

  if (ws.role === 'student' && ws.playerId) {
    room.players.delete(ws.playerId);
    broadcastToTeachers(room, { type: 'player_left', name: ws.playerName, playerId: ws.playerId });
  }

  // If a room has no sockets left at all, clean it up after a short grace period
  // (handles the teacher briefly refreshing the page).
  const code = ws.roomCode;
  setTimeout(() => {
    const r = rooms.get(code);
    if (r && r.sockets.size === 0) rooms.delete(code);
  }, 5 * 60 * 1000);
}

server.listen(PORT, () => {
  console.log(`Pirate game server running on port ${PORT}`);
});
