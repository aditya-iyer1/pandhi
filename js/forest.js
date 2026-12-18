const Forest = (() => {
  const TOKEN = 'puffage_forest_session';
  const API_ORIGIN = new URL(API_BASE_URL).origin;
  const characters = {
    fireboy: { name: 'Fireboy', keys: { ArrowLeft: 1, ArrowRight: 2, ArrowUp: 4 }, controls: '← / → to move, ↑ to jump' },
    watergirl: { name: 'Watergirl', keys: { KeyA: 1, KeyD: 2, KeyW: 4 }, controls: 'A / D to move, W to jump' },
  };
  const ui = {};
  const held = new Map();
  let active = false;
  let lobby;
  let readyHold;
  let readyPulse;
  let readyButtons;
  let watchedToken;
  let room;
  let socket;
  let frame;
  let connected = false;
  let peerPresent = false;
  let runtimeReady = false;
  let bridgeReady = false;
  let generation = null;
  let progress = [];
  let progressRead = 0;
  let playSnapshot;
  let savedSnapshot;
  let statsRequest;
  let lastStatsSave = 0;
  let urgentStats = false;
  let currentLevel = null;
  let retry;
  let retries = 0;
  let connectTimeout;
  let bootTimeout;
  let peer;
  let ice = [];
  let receivingFrame = false;

  function status(message = '') {
    ui.status.textContent = message;
  }

  function post(type, data = {}) {
    if (!bridgeReady) return;
    frame?.contentWindow?.postMessage({ source: 'puffage-hub', type, ...data }, API_ORIGIN);
  }

  function send(message) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function token() {
    return loginStore.getItem(TOKEN);
  }

  function refreshLobby() {
    const unlocked = Boolean(token());
    ui.auth.hidden = unlocked;
    ui.readyLobby.hidden = !unlocked;
    const partner = lobby?.players.find((player) => player.username !== App.username);
    const name = App.username === 'kothi123' ? 'Pandhi' : 'Kothi';
    ui.toggle.dataset.partnerOnline = Boolean(partner?.online);
    ui.toggle.title = `Fireboy & Watergirl${partner?.online ? ` · ${name} is online` : ''}`;
    if (!unlocked) return;

    ui.presence.textContent = !connected ? 'Connecting…'
      : !partner?.online ? `${name} is offline.`
      : partner.inLobby ? `${name} is here.` : `${name} is online elsewhere on Puffage.`;
    const partnerChoice = partner?.ready && characters[partner.character]?.name;
    if (lobby?.starting) {
      ui.readyStatus.textContent = 'Starting the game…';
    } else if (lobby?.inGame && !room) {
      ui.readyStatus.textContent = 'A game is already open in another tab.';
    } else if (readyHold && partnerChoice && partner.character === readyHold.character) {
      ui.readyStatus.textContent = 'You chose the same character. Release and choose the other one.';
    } else if (partnerChoice) {
      ui.readyStatus.textContent = `${name} is holding Ready as ${partnerChoice}.`;
    } else if (readyHold) {
      ui.readyStatus.textContent = `Keep holding until ${name} is ready.`;
    } else {
      ui.readyStatus.textContent = '';
    }
    for (const button of readyButtons) {
      const held = readyHold?.button === button;
      button.disabled = !connected || (!lobby?.canReady && !held);
      button.setAttribute('aria-pressed', held);
      button.textContent = held ? 'Holding…' : 'Hold Ready';
    }
  }

  function releaseReady() {
    if (!readyHold) return;
    readyHold = null;
    clearInterval(readyPulse);
    send({ type: 'ready', held: false });
    refreshLobby();
  }

  function holdReady(button) {
    if (!active || !connected || room || !lobby?.canReady || readyHold) return;
    const character = button.dataset.forestReady;
    readyHold = { button, character };
    status();
    const pulse = () => send({ type: 'ready', held: true, character });
    pulse();
    readyPulse = setInterval(pulse, 400);
    refreshLobby();
  }

  function playTime(milliseconds) {
    const seconds = Math.floor(milliseconds / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }

  function renderProgress(rows, activeLevel = currentLevel) {
    progress = rows;
    currentLevel = activeLevel;
    const clears = rows.filter((row) => row.stars > 0);
    const stars = clears.reduce((sum, row) => sum + row.stars, 0);
    ui.progressLabel.textContent = `Shared progress · ${clears.length}/32 cleared · ${stars} stars`;
    ui.progress.hidden = false;
    const items = rows.map((row) => {
      const item = document.createElement('tr');
      const title = document.createElement('th');
      title.scope = 'row';
      title.textContent = row.level;
      item.append(title);
      const best = row.stars > 0 ? `${row.stars}/3 stars · ${row.seconds.toFixed(1)}s · ${row.diamonds} diamonds` : '—';
      for (const value of [playTime(row.elapsedMs), row.kothiDeaths, row.pandhiDeaths, best]) {
        const cell = document.createElement('td');
        cell.textContent = value;
        item.append(cell);
      }
      return item;
    });
    if (!items.length) {
      const item = document.createElement('tr');
      const cell = document.createElement('td');
      cell.colSpan = 5;
      cell.textContent = 'Play a level to start tracking time and deaths.';
      item.append(cell);
      items.push(item);
    }
    ui.results.replaceChildren(...items);

    const playing = room && rows.find((row) => row.level === currentLevel);
    ui.levelStats.hidden = !playing;
    if (playing) {
      ui.levelStats.textContent = `Level ${playing.level} · ${playTime(playing.elapsedMs)} total · Deaths: Kothi ${playing.kothiDeaths}, Pandhi ${playing.pandhiDeaths}`;
    }
  }

  function flushPlayStats(final = false) {
    if (!room?.runtime || !playSnapshot || playSnapshot === savedSnapshot) return;
    const url = `${API_ORIGIN}${room.runtime}stats`;
    const snapshot = playSnapshot;
    const body = JSON.stringify(snapshot);
    if (final) {
      if (!navigator.sendBeacon?.(url, body)) {
        fetch(url, { method: 'POST', body, keepalive: true }).catch(() => {});
      }
      return;
    }
    if (statsRequest) return;

    urgentStats = false;
    lastStatsSave = performance.now();
    const request = fetch(url, { method: 'POST', body });
    statsRequest = request;
    request.then((response) => {
      if (statsRequest === request && response.ok) savedSnapshot = snapshot;
    }).catch(() => {
      // Keep the snapshot for the next checkpoint or the final keepalive.
    }).finally(() => {
      if (statsRequest !== request) return;
      statsRequest = null;
      if (urgentStats) flushPlayStats();
    });
  }

  async function loadProgress() {
    const attempt = ++progressRead;
    if (!token()) return;
    try {
      const rows = await App.api('/forest/progress', { headers: { Authorization: `Bearer ${token()}` } });
      if (active && attempt === progressRead) renderProgress(rows);
    } catch (err) {
      if (!active || attempt !== progressRead) return;
      if (err.status === 401) {
        loginStore.removeItem(TOKEN);
        refreshLobby();
      } else {
        status('Could not load shared progress. You can retry by reopening the panel.');
      }
    }
  }

  function closePeer() {
    const current = peer;
    peer = null;
    ice = [];
    current?.close();
    ui.video.srcObject = null;
    ui.video.muted = true;
    ui.audio.textContent = 'Unmute stream';
    ui.video.hidden = true;
    ui.audio.hidden = true;
  }

  async function receiveSignal(signal) {
    if (room?.role === 0) {
      post('signal', { signal });
      return;
    }
    if (!room || !window.RTCPeerConnection) return;

    if (signal.candidate && !peer?.remoteDescription) {
      ice.push(signal.candidate);
      return;
    }

    try {
      if (signal.description?.type === 'offer') {
        const pending = ice;
        closePeer();
        const current = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
        peer = current;
        current.ontrack = (event) => {
          if (peer !== current) return;
          const stream = event.streams[0];
          if (ui.video.srcObject !== stream) ui.video.srcObject = stream;
          ui.audio.hidden = !stream.getAudioTracks().length;
          ui.video.play().catch(() => {});
        };
        current.onicecandidate = ({ candidate }) => {
          if (candidate && peer === current) send({ type: 'signal', signal: { candidate: candidate.toJSON() } });
        };
        current.onconnectionstatechange = () => {
          if (peer !== current) return;
          if (['failed', 'closed'].includes(current.connectionState)) closePeer();
          else if (current.connectionState === 'disconnected') ui.video.hidden = true;
        };

        await current.setRemoteDescription(signal.description);
        for (const candidate of [...pending, ...ice.splice(0)]) await current.addIceCandidate(candidate);
        await current.setLocalDescription(await current.createAnswer());
        if (peer === current) send({ type: 'signal', signal: { description: current.localDescription.toJSON() } });
      } else if (signal.candidate && peer) {
        await peer.addIceCandidate(signal.candidate);
      }
    } catch {
      closePeer();
    }
  }

  function drawFrame(bytes) {
    if (!room || room.role !== 1 || receivingFrame || !ui.video.hidden) return;
    receivingFrame = true;
    const streamGame = room.id;
    const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
    const image = new Image();
    image.onload = () => {
      if (room?.id !== streamGame || !ui.video.hidden) return;
      if (ui.stream.width !== image.width || ui.stream.height !== image.height) {
        ui.stream.width = image.width;
        ui.stream.height = image.height;
      }
      ui.stream.getContext('2d', { alpha: false }).drawImage(image, 0, 0);
      const firstFrame = ui.stream.hidden;
      ui.stream.hidden = false;
      ui.video.hidden = true;
      if (firstFrame) setStageStatus();
    };
    image.src = url;
    image.decode().catch(() => {}).finally(() => {
      receivingFrame = false;
      URL.revokeObjectURL(url);
    });
  }

  function setStageStatus() {
    if (!room || !connected) return;
    let stage = '';
    let message = '';
    if (!peerPresent) {
      const partner = room.character === 'fireboy' ? 'watergirl' : 'fireboy';
      stage = `Waiting for ${characters[partner].name}`;
      message = 'The game resumes when your partner returns.';
    } else if (room.role === 0 && !runtimeReady) {
      stage = 'Loading the Forest Temple…';
    } else if (room.role === 1 && ui.video.hidden && ui.stream.hidden) {
      stage = 'Waiting for the host’s game…';
    }
    ui.stage.dataset.wait = stage;
    if (frame) frame.inert = !peerPresent;
    status(message);
  }

  function showRoom(message) {
    clearTimeout(connectTimeout);
    retries = 0;
    connected = true;
    releaseReady();
    if (room && room.id !== message.id) clearRoom();
    room = message;
    progressRead += 1;
    renderProgress(message.progress);
    ui.lobby.hidden = true;
    ui.room.hidden = false;
    ui.leave.disabled = false;
    const character = characters[room.character];
    ui.role.textContent = `You’re playing ${character.name}`;
    ui.keyboard.textContent = `${character.controls}. ${room.role === 0 ? 'Choose levels on the map.' : 'Your partner chooses levels.'}`;
    if (room.role === 0 && !frame) {
      runtimeReady = false;
      frame = document.createElement('iframe');
      frame.title = 'The original Forest Temple game';
      frame.allow = 'autoplay';
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      frame.src = `${API_ORIGIN}${message.runtime}#parent=${encodeURIComponent(location.origin)}`;
      ui.host.replaceChildren(frame);
      bootTimeout = setTimeout(() => {
        if (!runtimeReady && room?.role === 0) status('The game took too long to start. Leave the game and hold Ready to try again.');
      }, 30_000);
    }
    setStageStatus();
  }

  function clearRoom() {
    flushPlayStats(true);
    playSnapshot = null;
    savedSnapshot = null;
    statsRequest = null;
    urgentStats = false;
    lastStatsSave = 0;
    currentLevel = null;
    ui.levelStats.hidden = true;
    clearTimeout(bootTimeout);
    clearKeys();
    closePeer();
    frame?.remove();
    frame = null;
    bridgeReady = false;
    generation = null;
    room = null;
    runtimeReady = false;
    peerPresent = false;
    ui.stream.hidden = true;
    ui.room.hidden = true;
    ui.lobby.hidden = false;
  }

  function closeSocket() {
    clearTimeout(retry);
    clearTimeout(connectTimeout);
    const current = socket;
    socket = null;
    connected = false;
    lobby = null;
    if (current && current.readyState < WebSocket.CLOSING) current.close();
  }

  function handleMessage(message) {
    switch (message.type) {
      case 'lobby':
        clearTimeout(connectTimeout);
        retries = 0;
        connected = true;
        lobby = message;
        if (room && !message.inGame) clearRoom();
        if (readyHold && !message.canReady && !message.starting) releaseReady();
        refreshLobby();
        break;
      case 'game':
        if (active) showRoom(message);
        break;
      case 'game-ended':
        clearRoom();
        status(message.reason);
        break;
      case 'presence': {
        if (!room) break;
        const wasPresent = peerPresent;
        peerPresent = Boolean(message.connected[1 - room.role]);
        const changed = generation !== message.generation;
        if (changed && wasPresent) {
          clearKeys();
          closePeer();
          ui.stream.hidden = true;
          post('presence', { paired: false });
        }
        generation = message.generation;
        if (changed) post('presence', { paired: peerPresent });
        setStageStatus();
        break;
      }
      case 'keys': post('guest-keys', { mask: message.mask }); break;
      case 'signal': receiveSignal(message.signal); break;
      case 'progress': if (active) renderProgress(message.progress, message.activeLevel); break;
      case 'error':
        if (active) status(message.error);
        if (message.code === 'auth') {
          loginStore.removeItem(TOKEN);
          closeSocket();
          clearRoom();
          ui.progress.hidden = true;
          refreshLobby();
        }
        break;
    }
  }

  function watch() {
    const session = token();
    if (socket && watchedToken === session) return;
    closeSocket();
    watchedToken = session;
    if (!session || !App.username) return;
    const endpoint = new URL('/forest/socket', API_BASE_URL);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const current = new WebSocket(endpoint);
    current.binaryType = 'arraybuffer';
    socket = current;
    refreshLobby();
    connectTimeout = setTimeout(() => current.close(), 75_000);
    current.addEventListener('open', () => {
      if (current === socket) send({ type: 'watch', token: session, inLobby: active });
    });
    current.addEventListener('message', (event) => {
      if (current !== socket) return;
      if (typeof event.data === 'string') handleMessage(JSON.parse(event.data));
      else if (active) drawFrame(event.data);
    });
    current.addEventListener('close', () => {
      if (current !== socket) return;
      closeSocket();
      peerPresent = false;
      clearKeys();
      releaseReady();
      post('presence', { paired: false });
      closePeer();
      ui.stream.hidden = true;
      if (room) {
        ui.stage.dataset.wait = 'Connection lost. Reconnecting…';
        ui.leave.disabled = true;
      }
      refreshLobby();
      retry = setTimeout(watch, Math.min(30_000, 500 * 2 ** Math.min(retries++, 6)));
    });
  }

  function publishKeys() {
    const mask = [...held.values()].reduce((all, bit) => all | bit, 0);
    if (room?.role === 1) send({ type: 'keys', mask });
    else if (room) {
      post('host-keys', { mask });
      if (mask) send({ type: 'activity' });
    }
  }

  function clearKeys() {
    if (!held.size) return;
    held.clear();
    publishKeys();
  }

  function handleKey(event) {
    const id = event.code;
    if (event.type === 'keyup' && held.delete(id)) {
      publishKeys();
      return;
    }
    const key = characters[room?.character]?.keys[id];
    if (!connected || !peerPresent || !key || event.altKey || event.ctrlKey || event.metaKey) return;
    if (['INPUT', 'TEXTAREA', 'BUTTON', 'SUMMARY'].includes(event.target.tagName) || event.target.isContentEditable) return;
    event.preventDefault();
    if (event.type !== 'keydown' || held.has(id)) return;
    held.set(id, key);
    publishKeys();
  }

  function onBridge(event) {
    if (event.source !== frame?.contentWindow || event.origin !== API_ORIGIN || event.data?.source !== 'puffage-forest') return;
    const message = event.data;
    switch (message.type) {
      case 'bridge-ready':
        bridgeReady = true;
        post('init', { progress, character: room.character });
        post('presence', { paired: peerPresent });
        break;
      case 'runtime-ready':
        runtimeReady = true;
        clearTimeout(bootTimeout);
        setStageStatus();
        break;
      case 'activity': send({ type: 'activity' }); break;
      case 'frame':
        if (connected && peerPresent && socket.bufferedAmount < 96 * 1024) socket.send(message.bytes);
        break;
      case 'complete': send({ type: 'complete', result: message.result }); break;
      case 'play-stats':
        playSnapshot = message.snapshot;
        urgentStats ||= message.important;
        if (urgentStats || performance.now() - lastStatsSave >= 3000) flushPlayStats();
        break;
      case 'signal': send({ type: 'signal', signal: message.signal }); break;
      case 'runtime-error': status(message.message); break;
    }
  }

  function init() {
    for (const id of ['toggle', 'lobby', 'auth', 'password', 'ready-lobby', 'presence', 'ready-status', 'room',
      'role', 'leave', 'stage', 'host', 'video', 'stream', 'audio', 'keyboard', 'status', 'progress',
      'progress-label', 'results', 'level-stats']) {
      ui[id.replace(/-([a-z])/g, (_dash, char) => char.toUpperCase())] = document.getElementById(`forest-${id}`);
    }

    readyButtons = document.querySelectorAll('[data-forest-ready]');
    for (const button of readyButtons) {
      button.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        if (readyHold) return;
        button.focus();
        button.setPointerCapture(event.pointerId);
        holdReady(button);
      });
      for (const event of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
        button.addEventListener(event, () => {
          if (readyHold?.button === button) releaseReady();
        });
      }
      button.addEventListener('keydown', (event) => {
        if (!['Space', 'Enter'].includes(event.code)) return;
        event.preventDefault();
        if (!event.repeat) holdReady(button);
      });
      button.addEventListener('keyup', (event) => {
        if (['Space', 'Enter'].includes(event.code) && readyHold?.button === button) releaseReady();
      });
    }

    ui.auth.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (ui.auth.querySelector('button').disabled) return;
      const button = ui.auth.querySelector('button');
      button.disabled = true;
      status('Unlocking Forest Temple…');
      try {
        const data = await App.api('/forest/session', {
          method: 'POST', body: JSON.stringify({ username: App.username, password: ui.password.value }),
        });
        loginStore.setItem(TOKEN, data.forestSession);
        ui.password.value = '';
        if (!active) return;
        refreshLobby();
        status();
        watch();
        loadProgress();
      } catch (err) {
        if (active) status(err.message);
      } finally {
        button.disabled = false;
      }
    });

    ui.leave.addEventListener('click', () => send({ type: 'leave' }));
    ui.video.addEventListener('playing', () => {
      if (room?.role !== 1 || !ui.video.srcObject) return;
      ui.video.hidden = false;
      ui.stream.hidden = true;
      send({ type: 'signal', signal: { videoReady: true } });
      setStageStatus();
    });
    ui.audio.addEventListener('click', () => {
      ui.video.muted = !ui.video.muted;
      ui.audio.textContent = ui.video.muted ? 'Unmute stream' : 'Mute stream';
    });

    window.addEventListener('keydown', handleKey);
    window.addEventListener('keyup', handleKey);
    window.addEventListener('blur', () => {
      clearKeys();
      releaseReady();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) return;
      clearKeys();
      releaseReady();
    });
    window.addEventListener('message', onBridge);
    window.addEventListener('pagehide', () => {
      releaseReady();
      flushPlayStats(true);
    });

    document.querySelectorAll('[data-forest-key]').forEach((button) => {
      button.addEventListener('pointerdown', (event) => {
        if (!connected || !peerPresent) return;
        event.preventDefault();
        button.setPointerCapture(event.pointerId);
        held.set(event.pointerId, Number(button.dataset.forestKey));
        publishKeys();
      });
      for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        button.addEventListener(name, (event) => {
          if (held.delete(event.pointerId)) publishKeys();
        });
      }
    });
  }

  return {
    init,
    watch,
    open() {
      if (active) return;
      active = true;
      refreshLobby();
      status();
      loadProgress();
      if (connected) send({ type: 'enter-lobby' });
      else watch();
    },
    close() {
      if (!active) return;
      active = false;
      progressRead += 1;
      releaseReady();
      send({ type: 'exit-lobby' });
      clearRoom();
    },
    signOut() {
      this.close();
      closeSocket();
      refreshLobby();
    },
  };
})();
