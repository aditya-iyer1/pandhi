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
const MAX_CONNECTIONS = 30;
const HOLD_MS = 600;
const READY_LEASE_MS = 1200;
const USERS = ['kothi123', 'pandhi'];
const CHARACTERS = ['fireboy', 'watergirl'];
const CONTROL_LIMIT = 180;
const IDLE_MS = 30 * 60_000;

function send(socket, message) {
  if (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < MAX_FRAME * 2) {
    socket.send(JSON.stringify(message));
  }
}

function installForest(app, server, isAllowedOrigin) {
  const online = new Set();
  const lobby = new Map();
  let game;
  let readyTimer;
  let starting = false;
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
        send(player?.socket, { type: 'progress', progress, activeLevel: game === room ? activeLevel : undefined });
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
      await updateProgress(room, () => savePlayStats(room.ticket, snapshot, room.players[0].username === 'kothi123'), snapshot.activeLevel);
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
    if (req.url !== PATH || !originLabel(req.headers.origin) || wss.clients.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req.headers.origin));
  });

  function lobbyState() {
    return USERS.map((username) => {
      const seat = lobby.get(username);
      return {
        username,
        online: [...online].some((client) => client.username === username),
        inLobby: Boolean(seat),
        character: seat?.character || null,
        ready: Boolean(seat && seat.readyUntil > Date.now()),
      };
    });
  }

  function publishLobby() {
    const players = lobbyState();
    for (const client of online) {
      send(client.socket, {
        type: 'lobby',
        players,
        canReady: !game && !starting && lobby.get(client.username) === client,
        inGame: Boolean(game),
        starting,
      });
    }
  }

  function publishGame() {
    const connected = game.players.map((seat) => Boolean(seat.socket));
    game.generation += 1;
    game.players.forEach((seat) => send(seat.socket, { type: 'presence', connected, generation: game.generation }));
  }

  function sendGame(room, role, progress) {
    const seat = room.players[role];
    send(seat.socket, {
      type: 'game', id: room.id, role, character: seat.character, progress,
      ...(role === 0 ? { runtime: `/forest/runtime/${room.ticket}/` } : {}),
    });
  }

  function endGame(reason) {
    const finished = game;
    game = null;
    finished.closedAt = Date.now();
    for (const seat of finished.players) {
      send(seat.socket, { type: 'game-ended', reason });
    }
    publishLobby();
  }

  function readyPair() {
    const pair = USERS.map((username) => lobby.get(username));
    if (game || !pair.every((seat) => seat?.socket?.readyState === WebSocket.OPEN && seat.readyUntil > Date.now())) return null;
    if (pair[0].character === pair[1].character) return null;
    return pair[0].character === 'fireboy' ? pair : pair.reverse();
  }

  async function startGame() {
    readyTimer = null;
    const pair = readyPair();
    if (!pair) {
      publishLobby();
      return;
    }

    starting = true;
    pair.forEach((seat) => { seat.readyUntil = 0; });
    publishLobby();
    try {
      if (!existsSync(path.join(BUILD, '.ready'))) throw new Error('Forest Temple is still being prepared on the server.');
      const progress = await readProgress();
      if (pair.some((seat) => lobby.get(seat.username) !== seat || seat.socket?.readyState !== WebSocket.OPEN)) return;
      game = {
        id: randomBytes(12).toString('base64url'),
        ticket: randomBytes(24).toString('base64url'),
        players: pair,
        generation: 0,
        touched: Date.now(),
      };
      tickets.set(game.ticket, game);
      game.players.forEach((_seat, role) => sendGame(game, role, progress));
      publishGame();
    } catch (err) {
      console.error('Forest Temple could not start', err);
      for (const seat of pair) send(seat.socket, { type: 'error', error: 'Could not start Forest Temple. Try holding Ready again.' });
    } finally {
      starting = false;
      publishLobby();
      checkReady();
    }
  }

  function checkReady() {
    if (starting || !readyPair()) {
      clearTimeout(readyTimer);
      readyTimer = null;
    } else if (!readyTimer) {
      readyTimer = setTimeout(startGame, HOLD_MS);
    }
  }

  async function enterLobby(client) {
    const previous = lobby.get(client.username);
    if (previous !== client) {
      if (previous) previous.readyUntil = 0;
      lobby.set(client.username, client);
      checkReady();
    }
    const room = game;
    const role = room?.players.findIndex((seat) => seat.username === client.username) ?? -1;
    if (role < 0) {
      publishLobby();
      return;
    }

    const previousSeat = room.players[role];
    try {
      if (previousSeat !== client) {
        send(previousSeat.socket, { type: 'game-ended', reason: 'The game moved to your other tab.' });
        room.players[role] = client;
      }
      client.character = previousSeat.character;
      const progress = await readProgress();
      if (game !== room || room.players[role] !== client || client.socket?.readyState !== WebSocket.OPEN) return;
      sendGame(room, role, progress);
      publishGame();
    } catch (err) {
      console.error('Forest Temple could not resume', err);
      send(client.socket, { type: 'error', error: 'Could not resume Forest Temple. Reopen the game to retry.' });
    } finally {
      publishLobby();
    }
  }

  wss.on('connection', (socket, origin) => {
    let client;
    let alive = true;
    let windowStart = Date.now();
    let messages = 0;
    let frames = 0;
    let saving = false;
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
      if (!client) return;
      online.delete(client);
      client.socket = null;
      if (lobby.get(client.username) === client) lobby.delete(client.username);
      checkReady();
      if (game?.players.includes(client)) publishGame();
      publishLobby();
    });

    socket.on('message', async (data, binary) => {
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        messages = 0;
        frames = 0;
      }

      const room = game;
      const role = room?.players.indexOf(client) ?? -1;
      const partner = role >= 0 ? room.players[1 - role].socket : null;

      if (binary) {
        if (role !== 0 || ++frames > 26 || data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return;
        if (partner?.readyState === WebSocket.OPEN && partner.bufferedAmount < MAX_FRAME) partner.send(data, { binary: true });
        return;
      }

      if (++messages > CONTROL_LIMIT || data.length > 16_384) return socket.close(1008);
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (!message || typeof message.type !== 'string') return;

      if (!client) {
        if (message.type !== 'watch') return;
        const username = forestUser(message.token);
        if (!username) {
          send(socket, { type: 'error', error: 'Unlock Forest Temple to play.', code: 'auth' });
          socket.close(4003, 'Forest Temple sign-in expired');
          return;
        }
        client = { username, socket, origin, character: null, readyUntil: 0 };
        clearTimeout(joinTimeout);
        online.add(client);
        if (message.inLobby) await enterLobby(client);
        else publishLobby();
        return;
      }

      if (message.type === 'enter-lobby') {
        await enterLobby(client);
        return;
      }
      if (message.type === 'exit-lobby') {
        if (lobby.get(client.username) === client) lobby.delete(client.username);
        client.readyUntil = 0;
        checkReady();
        if (role >= 0) endGame('Your partner left the game.');
        else publishLobby();
        return;
      }
      if (message.type === 'ready' && !room && !starting && lobby.get(client.username) === client) {
        if (message.held === true && CHARACTERS.includes(message.character)) {
          if (client.character === message.character && client.readyUntil > now) {
            client.readyUntil = now + READY_LEASE_MS;
            return;
          }
          clearTimeout(readyTimer);
          readyTimer = null;
          client.character = message.character;
          client.readyUntil = now + READY_LEASE_MS;
        } else {
          client.readyUntil = 0;
        }
        checkReady();
        publishLobby();
        return;
      }
      if (role < 0) return;

      if (message.type === 'leave') {
        endGame('The game ended. Hold Ready to play again.');
      } else if (message.type === 'keys' && role === 1 && Number.isInteger(message.mask)
          && message.mask >= 0 && message.mask <= 7) {
        room.touched = now;
        send(partner, { type: 'keys', mask: message.mask });
      } else if (message.type === 'signal' && message.signal && typeof message.signal === 'object') {
        send(partner, { type: 'signal', signal: message.signal });
      } else if (message.type === 'activity' && role === 0) {
        room.touched = now;
      } else if (message.type === 'complete' && role === 0 && partner && validResult(message.result) && !saving) {
        saving = true;
        try {
          await updateProgress(room, () => saveResult(message.result));
        } catch (err) {
          console.error('Forest Temple could not save shared progress', err);
          send(socket, { type: 'error', error: 'Could not save that result. Your game can continue.' });
        } finally {
          saving = false;
        }
      }
    });
  });

  const expireReady = setInterval(() => {
    const now = Date.now();
    const expired = [...lobby.values()].filter((seat) => seat.readyUntil > 0 && seat.readyUntil <= now);
    if (!expired.length) return;
    expired.forEach((seat) => { seat.readyUntil = 0; });
    checkReady();
    publishLobby();
  }, 400);

  const cleanup = setInterval(() => {
    for (const [ticket, room] of tickets) {
      if (room.closedAt && Date.now() - room.closedAt > 60_000) tickets.delete(ticket);
    }
    if (game && Date.now() - game.touched >= IDLE_MS) endGame('The game expired. Hold Ready to start again.');
  }, 30_000);
  server.on('close', () => {
    clearTimeout(readyTimer);
    clearInterval(expireReady);
    clearInterval(cleanup);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  });
}

module.exports = { installForest };
