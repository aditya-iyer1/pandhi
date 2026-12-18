const { existsSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const express = require('express');
const { WebSocket, WebSocketServer } = require('ws');
const { forestUser, forestLogin, issueForestSession } = require('./session');
const { readProgress, saveResult, validResult, savePlayStats, validPlayStats } = require('./progress');

const PATH = '/forest/socket';
const BUILD = path.resolve(__dirname, '../.forest-build');
const RUNTIME = path.join(__dirname, 'runtime');
const MAX_FRAME = 96 * 1024;
const MAX_ROOMS = 40;
const CONTROL_LIMIT = 180;
const IDLE_MS = 30 * 60_000;

function send(socket, message) {
  if (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < MAX_FRAME * 2) {
    socket.send(JSON.stringify(message));
  }
}

function installForest(app, server, isAllowedOrigin) {
  const rooms = new Map();
  const tickets = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  const originLabel = (origin) => origin && isAllowedOrigin(origin) && /^https?:\/\/[a-z0-9.:[\]-]+$/i.test(origin);
  const progress = async (_req, res, next) => {
    try {
      res.json(await readProgress());
    } catch (err) {
      next(err);
    }
  };

  app.post('/forest/session', (req, res) => {
    const username = req.body?.username;
    if (!forestLogin(username, req.body?.password)) {
      return res.status(401).json({ error: 'Check your Forest Temple password.' });
    }
    res.set('Cache-Control', 'no-store').json({ forestSession: issueForestSession(username) });
  });

  app.get('/forest/progress', (req, res, next) => {
    if (!forestUser(req.get('Authorization')?.replace(/^Bearer /, ''))) {
      return res.status(401).json({ error: 'Unlock Forest Temple to see your progress.' });
    }
    res.set('Cache-Control', 'no-store');
    return progress(req, res, next);
  });

  function updateProgress(room, write, activeLevel) {
    const save = (room.progressWrite || Promise.resolve()).then(async () => {
      const progress = await write();
      for (const player of room.players) {
        send(player?.socket, { type: 'progress', progress, activeLevel });
      }
    });
    room.progressWrite = save.catch(() => {});
    return save;
  }

  // The host can finish a keepalive save just after leaving its room.
  app.post('/forest/runtime/:ticket/stats', express.text({ limit: '16kb' }), async (req, res, next) => {
    const room = tickets.get(req.params.ticket);
    if (!room || (room.closedAt && Date.now() - room.closedAt > 60_000)
        || req.get('Origin') !== room.players[0]?.origin) return res.sendStatus(404);
    let snapshot;
    try { snapshot = JSON.parse(req.body); } catch { return res.sendStatus(400); }
    if (!validPlayStats(snapshot)) return res.sendStatus(400);
    try {
      await updateProgress(room, () => savePlayStats(room.ticket, snapshot), snapshot.activeLevel);
      return res.sendStatus(204);
    } catch (err) {
      return next(err);
    }
  });

  app.use('/forest/runtime/:ticket', (req, res, next) => {
    const room = tickets.get(req.params.ticket);
    if (!room?.players[0]?.socket || room.closedAt) return res.sendStatus(404);
    res.set({
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': [
        "default-src 'none'", "script-src 'self' 'unsafe-eval'", "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob: data:",
        "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
        `frame-ancestors ${room.players[0].origin}`,
      ].join('; '),
    });
    // The runner should only ever serve the pinned build and the local bridge.
    next();
  }, express.static(RUNTIME, { cacheControl: false, redirect: false }),
     express.static(BUILD, { cacheControl: false, redirect: false, index: false }));

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== PATH || !originLabel(req.headers.origin) || wss.clients.size >= MAX_ROOMS * 3) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req.headers.origin));
  });

  function publish(room) {
    const connected = room.players.map((seat) => Boolean(seat?.socket));
    room.generation += 1;
    room.players.forEach((seat) => send(seat?.socket, { type: 'presence', connected, generation: room.generation }));
  }

  function closeRoom(room, reason) {
    rooms.delete(room.code);
    room.closedAt = Date.now();
    for (const seat of room.players) seat?.socket?.close(4000, reason);
  }

  wss.on('connection', (socket, origin) => {
    let room;
    let role;
    let seat;
    let joining = false;
    let alive = true;
    let windowStart = Date.now();
    let messages = 0;
    let frames = 0;
    let saving = false;
    const fail = (error, code) => send(socket, { type: 'error', error, code });
    const peer = () => room.players[1 - role]?.socket;
    const joinTimeout = setTimeout(() => socket.close(), 12_000);
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, 12_000);

    socket.on('pong', () => { alive = true; });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(joinTimeout);
      clearInterval(heartbeat);
      if (room?.players[role] !== seat || seat?.socket !== socket) return;
      seat.socket = null;
      if (rooms.has(room.code)) publish(room);
    });

    async function enter(message) {
      const username = forestUser(message.token);
      if (!username) return fail('Unlock Forest Temple to join a room.', 'auth');
      if (!existsSync(path.join(BUILD, '.ready'))) {
        return fail('Forest Temple is still being prepared on the server.');
      }

      let target;
      if (message.type === 'create') {
        if (rooms.size >= MAX_ROOMS) return fail('All rooms are busy. Try again in a moment.');
        let code;
        do { code = randomBytes(4).toString('hex').toUpperCase(); } while (rooms.has(code));
        target = { code, ticket: randomBytes(24).toString('base64url'), players: [null, null], generation: 0, touched: Date.now() };
      } else {
        target = typeof message.code === 'string' && rooms.get(message.code.trim().toUpperCase());
        if (!target) return fail('This room has expired or the code is incorrect.', 'missing');
      }

      joining = true;
      let progress;
      try {
        progress = await readProgress();
      } catch (err) {
        console.error('Forest Temple could not read shared progress', err);
        fail('Could not load shared progress. Try again.');
        return;
      } finally {
        joining = false;
      }
      if (socket.readyState !== WebSocket.OPEN) return;
      if (message.type === 'create') {
        if (rooms.size >= MAX_ROOMS) return fail('All rooms are busy. Try again in a moment.');
        rooms.set(target.code, target);
        tickets.set(target.ticket, target);
        role = 0;
      } else {
        if (!rooms.has(target.code)) return fail('This room has expired.', 'missing');
        role = target.players.findIndex((player) => player?.username === username);
        if (role < 0) role = target.players.indexOf(null);
        if (role < 0) return fail('This room already has two players.');
      }

      room = target;
      seat = { username, socket, origin };
      const previous = room.players[role]?.socket;
      room.players[role] = seat;
      previous?.close(4001, 'Room opened in another tab');
      room.touched = Date.now();
      clearTimeout(joinTimeout);
      send(socket, {
        type: 'welcome', code: room.code, role, progress,
        character: username === 'kothi123' ? 'fireboy' : 'watergirl',
        ...(role === 0 ? { runtime: `/forest/runtime/${room.ticket}/` } : {}),
      });
      publish(room);
    }

    socket.on('message', async (data, binary) => {
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        messages = 0;
        frames = 0;
      }

      if (binary) {
        if (!room || role !== 0 || room.players[role] !== seat || ++frames > 26) return;
        const guest = peer();
        if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return;
        if (guest?.readyState === WebSocket.OPEN && guest.bufferedAmount < MAX_FRAME) guest.send(data, { binary: true });
        return;
      }

      if (++messages > CONTROL_LIMIT || data.length > 16_384) return socket.close(1008);
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (!message || typeof message.type !== 'string') return;
      if (!room) {
        if (!joining && ['create', 'join'].includes(message.type)) await enter(message);
        return;
      }
      if (room.players[role] !== seat) return;

      if (message.type === 'leave') {
        if (role === 0) closeRoom(room, 'The host closed the room');
        else {
          room.players[1] = null;
          publish(room);
          socket.close();
        }
        return;
      }

      if (message.type === 'keys' && role === 1 && Number.isInteger(message.mask)
          && message.mask >= 0 && message.mask <= 7) {
        room.touched = now;
        send(peer(), { type: 'keys', mask: message.mask });
      } else if (message.type === 'signal' && message.signal && typeof message.signal === 'object') {
        send(peer(), { type: 'signal', signal: message.signal });
      } else if (message.type === 'activity' && role === 0) {
        room.touched = now;
      } else if (message.type === 'complete' && role === 0 && peer() && validResult(message.result) && !saving) {
        saving = true;
        try {
          await updateProgress(room, () => saveResult(message.result));
        } catch (err) {
          console.error('Forest Temple could not save shared progress', err);
          fail('Could not save that result. Your game can continue.');
        } finally {
          saving = false;
        }
      }
    });
  });

  const cleanup = setInterval(() => {
    for (const [ticket, room] of tickets) {
      if (room.closedAt && Date.now() - room.closedAt > 60_000) tickets.delete(ticket);
    }
    for (const room of rooms.values()) {
      if (Date.now() - room.touched >= IDLE_MS) closeRoom(room, 'The room expired');
    }
  }, 30_000);
  server.on('close', () => {
    clearInterval(cleanup);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  });
}

module.exports = { installForest };
