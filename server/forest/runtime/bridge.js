(() => {
  const parentOrigin = new URLSearchParams(location.hash.slice(1)).get('parent');
  if (!parentOrigin || window.parent === window) return;

  const post = (type, data = {}, transfer = []) => {
    window.parent.postMessage({ source: 'puffage-forest', type, ...data }, parentOrigin, transfer);
  };
  const keyCodes = { fireboy: [37, 39, 38], watergirl: [65, 68, 87] };
  const run = crypto.randomUUID();
  const playStats = new Map();
  let hostCharacter;
  let guestCharacter;
  let playingLevel = null;
  let displayedLevel = null;
  let sampledAt = performance.now();
  const values = new Map();
  let game;
  let paired = false;
  let initialized = false;
  let encoding = false;
  let pausedForPartner = false;
  let pausedClock;
  let peer;
  let direct = false;
  let videoReady = false;
  let releaseAudio;
  let ice = [];
  let timer;

  const frame = document.createElement('canvas');
  const context = frame.getContext('2d', { alpha: false });

  function applyKeys(player, mask) {
    const keyboard = game?.input?.keyboard;
    if (!keyboard) return;
    for (const [index, keyCode] of keyCodes[player].entries()) {
      const down = Boolean(mask & (1 << index));
      if (Boolean(keyboard.isDown(keyCode)) === down) continue;
      const action = down ? 'processKeyDown' : 'processKeyUp';
      keyboard[action]({ keyCode, preventDefault() {} });
    }
  }

  function totalsFor(level) {
    if (!playStats.has(level)) {
      playStats.set(level, { level, elapsedMs: 0, fireboyDeaths: 0, watergirlDeaths: 0 });
    }
    return playStats.get(level);
  }

  function publishStats(activeLevel, important) {
    post('play-stats', { snapshot: { run, levels: [...playStats.values()], activeLevel }, important });
  }

  function samplePlayTime(publish = true) {
    const now = performance.now();
    const previous = playingLevel;
    if (previous !== null) {
      // Don't count a sleeping or suspended browser as continuous play.
      totalsFor(previous).elapsedMs += Math.min(1000, Math.round(now - sampledAt));
    }
    sampledAt = now;

    const level = game?.level;
    const clock = level?.ui?.clock;
    const levelId = level?.levelData?.id;
    playingLevel = paired && game?.state?.current === 'level'
      && clock?.startTime != null && !clock.stopped && !game.paused && !game.physics.box2d.paused
      && !level.ended && !level.pers1.dying && !level.pers2.dying && Number.isInteger(levelId)
      ? levelId : null;
    if (playingLevel !== null) totalsFor(playingLevel);
    const shown = ['level', 'endGame'].includes(game?.state?.current) && playStats.has(levelId) ? levelId : null;
    const changed = displayedLevel !== shown || previous !== playingLevel;
    displayedLevel = shown;
    if (publish && (previous !== null || playingLevel !== null || changed)) publishStats(shown, changed);
  }

  function setPaired(value) {
    paired = value;
    if (!paired) {
      applyKeys('fireboy', 0);
      applyKeys('watergirl', 0);
      samplePlayTime();
      if (game?.state?.current === 'level' && !game.paused) {
        const clock = game.level?.ui?.clock;
        if (clock?.startTime != null && !clock.stopped) {
          clock.pause();
          pausedClock = clock;
        }
        game.paused = true;
        pausedForPartner = true;
      }
      closePeer();
    } else {
      if (pausedForPartner) {
        game.paused = false;
        if (pausedClock && pausedClock === game.level?.ui?.clock) pausedClock.resume();
      }
      pausedForPartner = false;
      pausedClock = null;
      if (game?.canvas) startPeer();
    }
  }

  async function relayFrame() {
    if (!paired || direct || encoding || !game?.canvas?.width) return;
    encoding = true;
    try {
      const width = Math.min(768, game.canvas.width);
      const height = Math.round(width * game.canvas.height / game.canvas.width);
      if (frame.width !== width || frame.height !== height) {
        frame.width = width;
        frame.height = height;
      }
      context.drawImage(game.canvas, 0, 0, frame.width, frame.height);
      const jpeg = await new Promise((resolve) => frame.toBlob(resolve, 'image/jpeg', 0.72));
      if (!jpeg || jpeg.size > 96 * 1024 || !paired || direct) return;
      const bytes = await jpeg.arrayBuffer();
      post('frame', { bytes }, [bytes]);
    } catch {
      clearInterval(timer);
      post('runtime-error', { message: 'The game canvas could not be shared.' });
    } finally {
      encoding = false;
    }
  }

  function closePeer() {
    const current = peer;
    peer = null;
    direct = false;
    videoReady = false;
    ice = [];
    releaseAudio?.();
    releaseAudio = null;
    if (!current) return;
    current.getSenders().forEach((sender) => sender.track?.stop());
    current.close();
  }

  async function startPeer() {
    if (peer || !game.canvas?.captureStream || !window.RTCPeerConnection) return;
    const current = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    peer = current;
    try {
      const stream = game.canvas.captureStream(30);
      if (!stream.getVideoTracks().length) return closePeer();
      stream.getTracks().forEach((track) => current.addTrack(track, stream));
      const audioContext = game.sound?.context;
      if (audioContext?.createMediaStreamDestination && game.sound.masterGain) {
        const destination = audioContext.createMediaStreamDestination();
        game.sound.masterGain.connect(destination);
        destination.stream.getTracks().forEach((track) => current.addTrack(track, stream));
        releaseAudio = () => game.sound.masterGain.disconnect(destination);
      }
      current.onicecandidate = ({ candidate }) => {
        if (peer === current && candidate) post('signal', { signal: { candidate: candidate.toJSON() } });
      };
      current.onconnectionstatechange = () => {
        if (peer !== current) return;
        direct = videoReady && current.connectionState === 'connected';
        if (current.connectionState === 'failed') closePeer();
      };
      await current.setLocalDescription(await current.createOffer());
      if (peer === current) post('signal', { signal: { description: current.localDescription.toJSON() } });
    } catch {
      if (peer === current) closePeer();
    }
  }

  async function receiveSignal(signal) {
    const current = peer;
    if (!current) return;
    try {
      if (signal.description?.type === 'answer') {
        await current.setRemoteDescription(signal.description);
        for (const candidate of ice.splice(0)) await current.addIceCandidate(candidate);
      } else if (signal.videoReady === true) {
        videoReady = true;
        direct = current.connectionState === 'connected';
      } else if (signal.candidate) {
        if (!current.remoteDescription) ice.push(signal.candidate);
        else await current.addIceCandidate(signal.candidate);
      }
    } catch {
      if (peer === current) closePeer();
    }
  }

  // The original game reads this adapter the same way it reads its browser save.
  values.set('settings', JSON.stringify({ controls: 'keyboard', vibrate: false, music: true, fx: true }));
  window.PuffageForest = {
    storage: {
      setNamespace() {},
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => { values.set(key, value); },
      clear: async () => { values.delete('progress'); },
    },
    attach(original) {
      game = original;
      setInterval(() => samplePlayTime(), 200);
      const boot = setInterval(() => {
        if (!game.canvas?.width || ['boot', 'load', ''].includes(game.state.current)) return;
        clearInterval(boot);
        post('runtime-ready');
        timer = setInterval(relayFrame, 55);
        if (paired) startPeer();
      }, 100);
    },
    death(level, character) {
      samplePlayTime(false);
      const totals = totalsFor(level);
      if (character === 'fb') totals.fireboyDeaths += 1;
      else if (character === 'wg') totals.watergirlDeaths += 1;
      publishStats(level, true);
    },
    complete({ state: result, data: level }) {
      samplePlayTime();
      post('complete', { result: {
        level: level.id, stars: result.stars, seconds: result.time,
        diamonds: result.diamonds, silverDiamond: result.silverDiamond,
      } });
    },
  };

  function initialize(progress, character) {
    if (initialized) return;
    initialized = true;
    hostCharacter = character;
    guestCharacter = character === 'fireboy' ? 'watergirl' : 'fireboy';
    const clears = progress.filter((row) => row.stars > 0);
    if (clears.length) {
      // Merge the saved records into the full original map by level number.
      fetch('data/forest/temple.json').then((response) => response.json()).then((temple) => {
        for (const row of clears) {
          const level = temple.levels.find((entry) => entry.id === row.level);
          if (!level) continue;
          level.played = true;
          level.best = { stars: row.stars, time: row.seconds, diamonds: row.diamonds, silverDiamond: row.silverDiamond };
        }
        values.set('progress', JSON.stringify({ temples: [temple] }));
      }).then(load).catch(() => post('runtime-error', { message: 'The original level map could not load.' }));
    } else {
      load();
    }
  }

  function load() {
    window.playBtn = false;
    const script = document.createElement('script');
    script.src = 'engine.js';
    script.addEventListener('error', () => post('runtime-error', { message: 'The original game engine could not load.' }));
    document.head.append(script);
  }

  window.addEventListener('message', (event) => {
    if (event.origin !== parentOrigin || event.source !== window.parent || event.data?.source !== 'puffage-hub') return;
    const message = event.data;
    switch (message.type) {
      case 'init': initialize(message.progress, message.character); break;
      case 'presence': setPaired(message.paired); break;
      case 'host-keys': if (paired || message.mask === 0) applyKeys(hostCharacter, message.mask); break;
      case 'guest-keys': if (paired || message.mask === 0) applyKeys(guestCharacter, message.mask); break;
      case 'signal': receiveSignal(message.signal); break;
    }
  });

  // Inside the game frame, the host can only use their account's character keys.
  for (const name of ['keydown', 'keyup']) {
    window.addEventListener(name, (event) => {
      const ownKey = keyCodes[hostCharacter]?.includes(event.keyCode);
      if (keyCodes[guestCharacter]?.includes(event.keyCode) || (!paired && ownKey)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (name === 'keydown' && !event.repeat && ownKey) {
        post('activity');
      }
    }, true);
  }
  window.addEventListener('pointerdown', () => {
    const audio = game?.sound?.context;
    if (audio?.state === 'suspended') audio.resume().catch(() => {});
    post('activity');
  });
  window.addEventListener('pagehide', closePeer);
  post('bridge-ready');
})();
