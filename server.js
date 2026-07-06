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

// code -> { squares, revealed: Map<index, {by, ts}>, players: Map<id, {name}>, sockets: Set<ws> }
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

function broadcastRoom(room, obj, exceptWs) {
  for (const s of room.sockets) {
    if (s !== exceptWs) send(s, obj);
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
      const code = generateCode();
      const squares = shuffle(SQUARES);
      const room = {
        squares,
        revealed: new Map(),
        players: new Map(),
        sockets: new Set([ws])
      };
      rooms.set(code, room);
      ws.roomCode = code;
      ws.role = 'teacher';
      send(ws, { type: 'game_created', code, squares });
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

      room.players.set(playerId, { name });
      room.sockets.add(ws);
      ws.roomCode = data.code;
      ws.role = 'student';
      ws.playerId = playerId;
      ws.playerName = name;

      const revealedArr = [...room.revealed.entries()].map(([index, v]) => ({ index, by: v.by, ts: v.ts }));
      send(ws, { type: 'joined', code: data.code, squares: room.squares, revealed: revealedArr, name });
      broadcastRoom(room, { type: 'player_joined', name, playerId }, ws);
      break;
    }

    case 'flip_square': {
      const room = rooms.get(ws.roomCode);
      if (!room || ws.role !== 'student') return;
      const idx = data.index;
      if (typeof idx !== 'number' || idx < 0 || idx >= room.squares.length) return;

      if (room.revealed.has(idx)) {
        const existing = room.revealed.get(idx);
        send(ws, { type: 'already_taken', index: idx, by: existing.by });
        return;
      }

      const val = { by: ws.playerName || 'Unknown', ts: Date.now() };
      room.revealed.set(idx, val);
      broadcastRoom(room, { type: 'revealed', index: idx, by: val.by, ts: val.ts }, null);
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
    broadcastRoom(room, { type: 'player_left', name: ws.playerName, playerId: ws.playerId });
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
