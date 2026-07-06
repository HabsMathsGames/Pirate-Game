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
  "Q - Question from the Teacher, First answer gets a bonus!",
  "Q - Question from the Teacher, First answer gets a bonus!"
];

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const GRID_COLS = 6;

function indexToCoord(i) {
  const x = i % GRID_COLS;
  const row = Math.floor(i / GRID_COLS);
  const y = (GRID_COLS - 1) - row;
  return { x, y };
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

// ---------------- static file server ----------------
const MIME = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css'
};

const server = http.createServer((req, res) => {
  let urlPath = req.url === '/' ? '/index.html' : req.url;
  const filePath = path.join(__dirname, 'public', urlPath);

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
      const room = {
        players: new Map(),
        sockets: new Set([ws]),
        paused: false
      };
      rooms.set(code, room);
      ws.roomCode = code;
      ws.role = 'teacher';
      send(ws, { type: 'game_created', code });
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
      const squares = shuffle(SQUARES); // each student gets their own independent board

      room.players.set(playerId, { name, squares, revealed: new Map() });
      room.sockets.add(ws);
      ws.roomCode = data.code;
      ws.role = 'student';
      ws.playerId = playerId;
      ws.playerName = name;

      send(ws, { type: 'joined', code: data.code, squares, name, paused: room.paused });
      broadcastToTeachers(room, { type: 'player_joined', name, playerId });
      break;
    }

    case 'flip_square': {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'student') return;
      if (room.paused) {
        send(ws, { type: 'flip_rejected', reason: 'paused' });
        return;
      }
      const player = room.players.get(ws.playerId);
      if (!player) return;

      const idx = data.index;
      if (typeof idx !== 'number' || idx < 0 || idx >= player.squares.length) return;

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

      const { x, y } = indexToCoord(idx);
      broadcastToTeachers(room, {
        type: 'student_revealed',
        name: player.name,
        playerId: ws.playerId,
        index: idx,
        x, y,
        text: player.squares[idx],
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

    default:
      break;
  }
}

function handleDisconnect(ws) {
  const room = rooms.get(ws.roomCode);
  if (!room) return;
  room.sockets.delete(ws);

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
