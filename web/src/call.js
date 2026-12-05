import { bytesToHex, randomBytes } from './core.js';

const RING_TIMEOUT_MS = 45_000;
const MAX_BUFFERED_ICE = 120;

function stopStream(stream) {
  if (!stream) return;
  for (const t of stream.getTracks()) { try { t.stop(); } catch { /* noop */ } }
}

/** Soft synthesized ringback (outgoing) and chime (incoming) — no audio files needed. */
function createRinger() {
  let ctx = null;
  let timer = null;
  function ensure() {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    if (!ctx) ctx = new AC();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
  function tone(freqs, dur = 0.22, gap = 0.1, vol = 0.06) {
    const c = ensure();
    if (!c) return;
    const t0 = c.currentTime;
    freqs.forEach((f, i) => {
      const start = t0 + i * (dur + gap);
      const osc = c.createOscillator();
      const g = c.createGain();
      osc.type = 'sine';
      osc.frequency.value = f;
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(vol, start + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
      osc.connect(g).connect(c.destination);
      osc.start(start);
      osc.stop(start + dur + 0.02);
    });
  }
  return {
    start(mode) {
      this.stop();
      if (mode === 'outgoing') {
        const beep = () => tone([425], 0.9, 0, 0.035);
        beep();
        timer = setInterval(beep, 3500);
      } else if (mode === 'incoming') {
        const chime = () => tone([659, 784, 988], 0.24, 0.08, 0.08);
        chime();
        timer = setInterval(chime, 2200);
      }
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
    },
  };
}

export function createCallManager({ engine, getIceServers, onState = () => {}, onEvent = () => {}, isPremium = () => false }) {
  const ringer = createRinger();
  let pc = null;
  let polite = false;
  let makingOffer = false;
  let ignoreOffer = false;
  let isSettingRemoteAnswerPending = false;
  let accepted = false;
  let hasRemoteOffer = false;
  let bufferedIce = [];
  const seenIce = new Set();
  const seenSdp = new Set();
  let sdpChain = Promise.resolve();
  let sendChain = Promise.resolve();
  let localSeq = 0;
  const controlSeq = new Map(); // op-group -> highest sq applied (independent per control channel)
  let maxControlSeq = 0;
  let inviteInterval = null;
  let timeoutTimer = null;
  let durationInterval = null;
  let mediaWatchdog = null;
  let iceFailTimer = null;
  let iceRestarted = false;
  let cameraTrack = null;
  let audioSender = null;
  let videoSender = null;
  let facingMode = 'user';
  let mediaRev = 0;
  let remoteRev = 0;
  let negotiationPending = false;
  let pendingEarlySdp = null;
  let debugLog = [];

  function logDebug(msg, extra) {
    const line = `${new Date().toISOString().slice(11, 23)} ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`;
    debugLog.push(line);
    if (debugLog.length > 80) debugLog.shift();
    if (typeof console !== 'undefined') console.debug('[LiteChat call]', msg, extra ?? '');
  }

  let s = freshState();

  function freshState() {
    return {
      phase: 'idle',
      callId: null,
      friendCode: null,
      direction: null, // 'out' | 'in'
      video: false,
      incomingVideo: false,
      muted: false,
      camOff: false,
      sharing: false,
      hdSharing: false,
      remoteSharing: false,
      remoteCamOn: null, // null = unknown (legacy peer), true/false = explicit signal
      hasRemoteVideo: false,
      speaker: true,
      facingMode: 'user',
      startedAt: null,
      durationSec: 0,
      statusText: '',
      localStream: null,
      remoteStream: null,
      previewStream: null,
      mediaRev: 0,
      remoteRev: 0,
      localTrackId: '',
      remoteTrackId: '',
      notice: '',
    };
  }

  function update(patch) {
    s = { ...s, ...patch };
    onState(s);
  }

  /** Serialize outgoing signals so SDP can never be overtaken by ICE during async encryption. */
  function sendSig(op, extra = {}, urgent = true) {
    const callId = s.callId;
    const friendCode = s.friendCode;
    if (!callId || !friendCode) return Promise.resolve(false);
    const sq = ++localSeq;
    const payload = { id: callId, op, sq, ...extra };
    const run = sendChain.then(() => engine.sendCallSignal(friendCode, payload, { urgent: true }));
    sendChain = run.catch(() => false);
    return run;
  }

  async function gumWithRetry(constraints) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      // Android WebView may cancel the first request while OS permission dialogs are on screen;
      // once the user taps Allow, an immediate retry succeeds.
      if (['NotAllowedError', 'AbortError', 'NotReadableError', 'TrackStartError'].includes(e?.name)) {
        await new Promise((r) => setTimeout(r, 450));
        return navigator.mediaDevices.getUserMedia(constraints);
      }
      throw e;
    }
  }

  function cameraConstraints() {
    const hd = !!isPremium?.();
    return {
      width: { ideal: hd ? 1920 : 1280 },
      height: { ideal: hd ? 1080 : 720 },
      ...(hd ? { frameRate: { ideal: 30 } } : {}),
      facingMode: { ideal: facingMode },
    };
  }

  async function acquireMedia(video) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Микрофон/камера недоступны в этом окружении');
    }
    setNativeCallMode(true);
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (video) {
      try {
        const stream = await gumWithRetry({
          audio,
          video: cameraConstraints(),
        });
        return { stream, video: true, notice: '' };
      } catch (e) {
        logDebug('video getUserMedia failed, fallback to audio', { name: e.name, msg: e.message });
        const stream = await gumWithRetry({ audio, video: false });
        return { stream, video: false, notice: 'Камера недоступна — звонок продолжится со звуком' };
      }
    }
    const stream = await gumWithRetry({ audio, video: false });
    return { stream, video: false, notice: '' };
  }

  function syncLocalState(extra = {}) {
    const next = { ...s, ...extra };
    const liveCam = !!(cameraTrack && cameraTrack.readyState === 'live' && cameraTrack.enabled && !next.sharing);
    mediaRev++;
    update({
      ...extra,
      localTrackId: next.sharing
        ? (next.previewStream?.getVideoTracks()[0]?.id || '')
        : (liveCam ? cameraTrack.id : ''),
      mediaRev,
      facingMode,
    });
  }

  function syncRemoteState(extra = {}) {
    const next = { ...s, ...extra };
    const remote = next.remoteStream;
    const vids = remote ? remote.getVideoTracks() : [];
    const liveVid = vids.find((t) => t.readyState === 'live');
    const unmuted = vids.some((t) => t.readyState === 'live' && !t.muted);
    const wantsVideo = !!(next.remoteSharing || next.remoteCamOn !== false);
    const nextHas = !!(unmuted && wantsVideo);
    if (
      nextHas === s.hasRemoteVideo
      && (liveVid?.id || '') === s.remoteTrackId
      && Object.keys(extra).every((k) => s[k] === extra[k])
    ) return;
    remoteRev++;
    update({
      ...extra,
      hasRemoteVideo: nextHas,
      remoteTrackId: liveVid?.id || '',
      remoteRev,
    });
  }

  async function flushBufferedIce() {
    if (!pc || !pc.remoteDescription || !pc.remoteDescription.type) return;
    const list = bufferedIce.splice(0);
    for (const cand of list) {
      try { await pc.addIceCandidate(cand); }
      catch (e) { if (!ignoreOffer) logDebug('addIceCandidate failed', { msg: e.message }); }
    }
  }

  async function runNegotiation(conn) {
    if (!accepted || (polite && !hasRemoteOffer)) return;
    if (makingOffer || conn.signalingState !== 'stable') {
      negotiationPending = true;
      return;
    }
    try {
      makingOffer = true;
      negotiationPending = false;
      logDebug('onnegotiationneeded -> offer', { polite });
      await conn.setLocalDescription();
      await sendSig('sdp', { sdp: conn.localDescription });
    } catch (e) {
      logDebug('negotiation offer failed', { msg: e.message });
    } finally {
      makingOffer = false;
    }
  }

  function createPeerConnection() {
    const iceServers = getIceServers() || [];
    logDebug('createPeerConnection', { iceCount: iceServers.length });
    const conn = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 2 });
    pc = conn;

    conn.onicecandidate = (e) => {
      if (e.candidate) sendSig('ice', { cand: e.candidate.toJSON() }, false);
      else sendSig('ice', { cand: null }, false); // end-of-candidates marker
    };

    conn.onnegotiationneeded = () => { runNegotiation(conn); };

    conn.ontrack = (e) => {
      let remote = s.remoteStream;
      if (!remote) {
        remote = new MediaStream();
        update({ remoteStream: remote });
      }
      const incomingTracks = e.streams && e.streams[0] ? e.streams[0].getTracks() : [e.track];
      for (const track of incomingTracks) {
        if (!remote.getTracks().some((t) => t.id === track.id)) remote.addTrack(track);
        const onChange = () => syncRemoteState();
        track.addEventListener('unmute', onChange);
        track.addEventListener('mute', onChange);
        track.addEventListener('ended', onChange);
      }
      logDebug('ontrack', { kind: e.track.kind, id: e.track.id, muted: e.track.muted });
      syncRemoteState();
      if (s.phase !== 'active') markConnected();
    };

    conn.oniceconnectionstatechange = () => {
      const st = conn.iceConnectionState;
      logDebug('iceConnectionState', { st });
      if (st === 'connected' || st === 'completed') {
        if (iceFailTimer) { clearTimeout(iceFailTimer); iceFailTimer = null; }
        markConnected();
        if (s.statusText) update({ statusText: '' });
      } else if (st === 'failed') {
        if (!iceFailTimer) {
          iceFailTimer = setTimeout(() => {
            if (pc === conn && (conn.iceConnectionState === 'failed')) endCall({ reason: 'failed' });
          }, 12_000);
        }
        if (!polite && !iceRestarted && accepted && conn.signalingState === 'stable') {
          iceRestarted = true;
          update({ statusText: 'Восстановление связи…' });
          (async () => {
            makingOffer = true;
            await conn.setLocalDescription({ iceRestart: true });
            await sendSig('sdp', { sdp: conn.localDescription });
          })()
            .catch(() => endCall({ reason: 'failed' }))
            .finally(() => { makingOffer = false; });
        } else if (accepted) {
          update({ statusText: 'Проблема с сетью (NAT). Попробуйте ещё раз или задайте TURN в настройках.' });
        }
      } else if (st === 'disconnected' && s.phase === 'active') {
        update({ statusText: 'Связь прервалась, переподключение…' });
      }
    };

    return conn;
  }

  function startWatchdog() {
    if (mediaWatchdog) return;
    mediaWatchdog = setInterval(() => {
      if (s.remoteStream) syncRemoteState();
      if (pc) {
        for (const t of s.remoteStream?.getAudioTracks() || []) {
          if (t.readyState === 'ended') t.stop();
        }
      }
    }, 500);
  }

  function markConnected() {
    if (s.phase === 'active') return;
    if (inviteInterval) { clearInterval(inviteInterval); inviteInterval = null; }
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    ringer.stop();
    const startedAt = s.startedAt || Date.now();
    update({ phase: 'active', startedAt, statusText: '' });
    setNativeCallMode(true);
    startWatchdog();
    if (!durationInterval) {
      durationInterval = setInterval(() => {
        if (s.startedAt) update({ durationSec: Math.floor((Date.now() - s.startedAt) / 1000) });
      }, 1000);
    }
  }

  function setNativeCallMode(on) {
    try {
      if (window.LiteChatAndroid?.setCallActive) window.LiteChatAndroid.setCallActive(on || s.phase !== 'idle');
      if (window.LiteChatAndroid?.setKeepScreenOn) window.LiteChatAndroid.setKeepScreenOn(on);
      if (window.LiteChatAndroid?.setAudioCallMode) window.LiteChatAndroid.setAudioCallMode(on, s.speaker);
    } catch { /* browser */ }
  }

  function addLocalTracks(conn, stream) {
    const audioTrack = stream.getAudioTracks()[0] || null;
    cameraTrack = stream.getVideoTracks()[0] || null;
    if (audioTrack) audioSender = conn.addTrack(audioTrack, stream);
    if (cameraTrack) {
      cameraTrack.contentHint = 'motion';
      videoSender = conn.addTrack(cameraTrack, stream);
    }
    syncLocalState({ localStream: stream });
  }

  function resetCallVars() {
    polite = false;
    makingOffer = false;
    ignoreOffer = false;
    isSettingRemoteAnswerPending = false;
    accepted = false;
    hasRemoteOffer = false;
    bufferedIce = [];
    seenIce.clear();
    seenSdp.clear();
    sdpChain = Promise.resolve();
    sendChain = Promise.resolve();
    localSeq = 0;
    controlSeq.clear();
    maxControlSeq = 0;
    iceRestarted = false;
    negotiationPending = false;
    pendingEarlySdp = null;
    cameraTrack = null;
    audioSender = null;
    videoSender = null;
  }

  function cleanup() {
    logDebug('cleanup');
    ringer.stop();
    if (inviteInterval) { clearInterval(inviteInterval); inviteInterval = null; }
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    if (durationInterval) { clearInterval(durationInterval); durationInterval = null; }
    if (mediaWatchdog) { clearInterval(mediaWatchdog); mediaWatchdog = null; }
    if (iceFailTimer) { clearTimeout(iceFailTimer); iceFailTimer = null; }
    setNativeCallMode(false);
    stopStream(s.localStream);
    stopStream(s.remoteStream);
    stopStream(s.previewStream);
    if (pc) {
      try {
        pc.onicecandidate = null;
        pc.onnegotiationneeded = null;
        pc.ontrack = null;
        pc.oniceconnectionstatechange = null;
        pc.close();
      } catch { /* noop */ }
      pc = null;
    }
    resetCallVars();
    s = freshState();
    onState(s);
  }

  async function writeCallLog(status, dur = 0, friendCode = s.friendCode, type = s.video || s.incomingVideo ? 'video' : 'audio') {
    if (!friendCode) return;
    try {
      await engine.sendMessage(friendCode, '', { callLog: { type, status, dur } });
    } catch (e) {
      console.warn('call log write failed', e);
    }
  }

  async function endCall({ reason = 'hangup', remote = false } = {}) {
    if (s.phase === 'idle') return;
    const wasActive = s.phase === 'active';
    const { direction, friendCode, durationSec } = s;
    update({ phase: 'ending' });
    if (!remote) {
      if (reason === 'declined' || reason === 'busy') await sendSig('reject', { reason });
      else await sendSig('end', { reason });
    }
    let toastText = 'Звонок завершён';
    if (wasActive) {
      if (!remote) await writeCallLog('completed', durationSec, friendCode);
    } else if (reason === 'failed') {
      if (direction === 'out') await writeCallLog('failed', 0, friendCode);
      toastText = 'Не удалось установить P2P-соединение';
    } else if (reason === 'busy') {
      if (direction === 'out') await writeCallLog('busy', 0, friendCode);
      toastText = 'Абонент занят другим звонком';
    } else if (reason === 'declined') {
      if (direction === 'in' && !remote) await writeCallLog('declined', 0, friendCode);
      toastText = remote ? 'Звонок отклонён' : 'Вы отклонили звонок';
    } else if (reason === 'timeout') {
      if (direction === 'out') await writeCallLog('missed', 0, friendCode);
      toastText = direction === 'in' && remote ? 'Пропущенный звонок' : 'Нет ответа';
    } else if (reason === 'cancelled' || reason === 'hangup') {
      if (direction === 'out') await writeCallLog('cancelled', 0, friendCode);
      toastText = direction === 'in' && remote ? 'Пропущенный звонок' : 'Вызов отменён';
    }
    cleanup();
    onEvent('call-ended', { friendCode, reason, durationSec, wasActive, toastText });
  }

  async function handleSdp(desc) {
    const conn = pc;
    if (!conn || !desc || typeof desc.type !== 'string') return;
    const sdpKey = `${desc.type}:${desc.sdp}`;
    if (seenSdp.has(sdpKey)) return;
    seenSdp.add(sdpKey);

    try {
      // Ignore stale answers when we already returned to stable (duplicate from 2nd/3rd broker)
      if (desc.type === 'answer' && conn.signalingState === 'stable') return;
      const readyForOffer = !makingOffer && (conn.signalingState === 'stable' || isSettingRemoteAnswerPending);
      const offerCollision = desc.type === 'offer' && !readyForOffer;
      ignoreOffer = !polite && offerCollision;
      if (ignoreOffer) {
        logDebug('ignoring colliding offer (impolite)');
        return;
      }
      isSettingRemoteAnswerPending = desc.type === 'answer';
      if (offerCollision && polite) {
        logDebug('polite rollback before remote offer');
        try { await conn.setLocalDescription({ type: 'rollback' }); }
        catch (e) { logDebug('rollback unsupported/failed', { msg: e.message }); }
      }
      logDebug('setRemoteDescription', { type: desc.type, state: conn.signalingState });
      await conn.setRemoteDescription(desc);
      isSettingRemoteAnswerPending = false;
      if (desc.type === 'offer') {
        hasRemoteOffer = true;
        await flushBufferedIce();
        await conn.setLocalDescription();
        await sendSig('sdp', { sdp: conn.localDescription });
      } else {
        await flushBufferedIce();
      }
      if (negotiationPending && conn.signalingState === 'stable') {
        negotiationPending = false;
        runNegotiation(conn);
      }
    } catch (e) {
      isSettingRemoteAnswerPending = false;
      logDebug('SDP handling error', { type: desc.type, msg: e.message });
    }
  }

  return {
    get state() { return s; },
    getDebug() {
      return {
        phase: s.phase,
        callId: s.callId,
        polite,
        accepted,
        hasRemoteOffer,
        ice: pc?.iceConnectionState || 'none',
        conn: pc?.connectionState || 'none',
        sig: pc?.signalingState || 'none',
        localSeq,
        maxControlSeq,
        bufferedIce: bufferedIce.length,
        localTracks: s.localStream?.getTracks().map((t) => ({ kind: t.kind, id: t.id, enabled: t.enabled, state: t.readyState })) || [],
        previewTracks: s.previewStream?.getTracks().map((t) => ({ kind: t.kind, id: t.id, state: t.readyState })) || [],
        remoteTracks: s.remoteStream?.getTracks().map((t) => ({ kind: t.kind, id: t.id, muted: t.muted, state: t.readyState })) || [],
        senders: pc?.getSenders().map((x) => ({ kind: x.track?.kind || 'null', id: x.track?.id || null })) || [],
        log: debugLog.slice(-25),
      };
    },

    async startCall(friendCode, { video = false } = {}) {
      if (s.phase !== 'idle') {
        onEvent('call-error', { error: 'Вы уже в звонке' });
        return false;
      }
      update({ phase: 'outgoing', statusText: 'Запрашиваем доступ к микрофону…' });
      let media;
      try {
        media = await acquireMedia(video);
      } catch (e) {
        cleanup();
        onEvent('call-error', { error: 'Нет доступа к микрофону. Разрешите доступ в системных настройках.' });
        return false;
      }
      const callId = bytesToHex(randomBytes(10));
      update({
        phase: 'outgoing',
        callId,
        friendCode,
        direction: 'out',
        video: media.video,
        camOff: false,
        localStream: media.stream,
        statusText: 'Вызов…',
        notice: media.notice,
      });
      polite = false;
      const conn = createPeerConnection();
      addLocalTracks(conn, media.stream);
      ringer.start('outgoing');

      const invite = () => sendSig('invite', { video: media.video, cam: media.video, name: engine.identity?.name });
      await invite();
      inviteInterval = setInterval(() => {
        if (s.phase === 'outgoing') invite();
      }, 3000);
      timeoutTimer = setTimeout(() => {
        if (s.phase === 'outgoing') endCall({ reason: 'timeout' });
      }, RING_TIMEOUT_MS);
      return true;
    },

    async acceptCall({ withVideo = true } = {}) {
      if (s.phase !== 'incoming') return;
      const wantVideo = withVideo && s.incomingVideo;
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      ringer.stop();
      update({ phase: 'connecting', statusText: 'Подключаем микрофон…' });
      let media;
      try {
        media = await acquireMedia(wantVideo);
      } catch {
        await endCall({ reason: 'declined' });
        onEvent('call-error', { error: 'Нет доступа к микрофону' });
        return;
      }
      polite = true;
      const conn = createPeerConnection();
      // accepted stays false until 'accept' is sent so initial addTrack never emits a competing offer.
      addLocalTracks(conn, media.stream);
      update({
        localStream: media.stream,
        video: media.video || s.incomingVideo,
        camOff: !media.video,
        notice: media.notice,
        statusText: 'Соединение…',
      });
      setNativeCallMode(true);
      startWatchdog();
      await sendSig('accept', { video: media.video, cam: media.video });
      accepted = true;
      // If caller's offer already arrived while getUserMedia ran, process it now.
      if (pendingEarlySdp) {
        const early = pendingEarlySdp;
        pendingEarlySdp = null;
        sdpChain = sdpChain.then(() => handleSdp(early));
      }
    },

    rejectCall() { return endCall({ reason: 'declined' }); },
    hangup() { return endCall({ reason: s.phase === 'active' ? 'hangup' : 'cancelled' }); },

    async onSignal(friendCode, sig) {
      if (!sig || typeof sig.op !== 'string') return;

      if (sig.op === 'invite') {
        if (s.phase !== 'idle') {
          if (s.callId && s.callId !== sig.id) {
            engine.sendCallSignal(friendCode, { id: sig.id, op: 'reject', reason: 'busy' });
          }
          return;
        }
        resetCallVars();
        update({
          phase: 'incoming',
          callId: sig.id,
          friendCode,
          direction: 'in',
          incomingVideo: !!sig.video,
          video: !!sig.video,
          statusText: sig.video ? 'Входящий видеозвонок' : 'Входящий аудиозвонок',
        });
        ringer.start('incoming');
        onEvent('incoming-call', { friendCode, video: !!sig.video });
        await sendSig('ringing');
        timeoutTimer = setTimeout(() => {
          if (s.phase === 'incoming') {
            endCall({ reason: 'timeout', remote: false });
          }
        }, RING_TIMEOUT_MS + 5000);
        return;
      }

      if (!s.callId || sig.id !== s.callId || friendCode !== s.friendCode) return;
      if (s.phase === 'idle' || s.phase === 'ending') return;

      // Drop stale/duplicate control ops per independent channel (screen and cam must not block each other
      // when packets from 3 brokers arrive reordered). SDP/ICE use content-based dedup below.
      if (typeof sig.sq === 'number' && ['ringing', 'accept', 'reject', 'end', 'screen', 'cam'].includes(sig.op)) {
        const group = sig.op === 'reject' || sig.op === 'end' ? 'term' : sig.op;
        if (sig.sq <= (controlSeq.get(group) || 0)) return;
        controlSeq.set(group, sig.sq);
        if (sig.sq > maxControlSeq) maxControlSeq = sig.sq;
      }

      if (sig.op === 'ringing') {
        if (s.phase === 'outgoing') update({ statusText: 'Гудки…' });
      } else if (sig.op === 'accept') {
        if (s.direction !== 'out' || accepted) return;
        if (inviteInterval) { clearInterval(inviteInterval); inviteInterval = null; }
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
        ringer.stop();
        accepted = true;
        const camPatch = typeof sig.cam === 'boolean'
          ? { remoteCamOn: sig.cam }
          : (typeof sig.video === 'boolean' ? { remoteCamOn: sig.video } : {});
        update({ phase: 'connecting', statusText: 'Соединение…', ...camPatch });
        setNativeCallMode(true);
        startWatchdog();
        if (pc) runNegotiation(pc);
      } else if (sig.op === 'reject') {
        await endCall({ reason: sig.reason === 'busy' ? 'busy' : 'declined', remote: true });
      } else if (sig.op === 'end') {
        await endCall({ reason: sig.reason || 'hangup', remote: true });
      } else if (sig.op === 'screen') {
        const patch = { remoteSharing: !!sig.on };
        if (typeof sig.cam === 'boolean') patch.remoteCamOn = sig.cam;
        syncRemoteState(patch);
      } else if (sig.op === 'cam') {
        syncRemoteState({ remoteCamOn: !!sig.on });
      } else if (sig.op === 'ice') {
        // Buffer ICE even before accept (pc === null) and before remoteDescription!
        if (sig.cand) {
          const key = `${sig.cand.sdpMid}|${sig.cand.sdpMLineIndex}|${sig.cand.candidate}`;
          if (seenIce.has(key)) return;
          seenIce.add(key);
          if (seenIce.size > 600) seenIce.clear();
          if (!pc || !pc.remoteDescription || !pc.remoteDescription.type) {
            if (bufferedIce.length < MAX_BUFFERED_ICE) bufferedIce.push(sig.cand);
            return;
          }
          try { await pc.addIceCandidate(sig.cand); }
          catch (e) { if (!ignoreOffer) logDebug('ice add error', { msg: e.message }); }
        }
      } else if (sig.op === 'sdp' && sig.sdp) {
        if (!pc) {
          // Callee hasn't finished getUserMedia/accept yet — keep latest offer for acceptCall().
          pendingEarlySdp = sig.sdp;
          return;
        }
        sdpChain = sdpChain.then(() => handleSdp(sig.sdp));
      }
    },

    toggleMute() {
      const t = s.localStream?.getAudioTracks()[0];
      if (!t) return;
      t.enabled = !t.enabled;
      update({ muted: !t.enabled });
    },

    async toggleCamera() {
      if (s.sharing) await this.stopScreenShare();
      if (cameraTrack) {
        const enable = cameraTrack.enabled === false;
        cameraTrack.enabled = enable;
        syncLocalState({ camOff: !enable, video: s.video || enable });
        await sendSig('cam', { on: enable });
        return;
      }
      // Enable camera mid-call during an audio call.
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: cameraConstraints(),
        });
        const track = stream.getVideoTracks()[0];
        if (!track) throw new Error('no video track');
        track.contentHint = 'motion';
        cameraTrack = track;
        const local = s.localStream || new MediaStream();
        if (!local.getVideoTracks().some((t) => t.id === track.id)) local.addTrack(track);
        if (videoSender) await videoSender.replaceTrack(track);
        else if (pc) videoSender = pc.addTrack(track, local);
        syncLocalState({ camOff: false, video: true, localStream: local });
        await sendSig('cam', { on: true });
      } catch (e) {
        logDebug('enable camera failed', { msg: e.message });
        onEvent('call-error', { error: 'Не удалось включить камеру. Проверьте разрешение в настройках.' });
      }
    },

    async flipCamera() {
      if (!cameraTrack || s.sharing) return;
      const prevFacing = facingMode;
      facingMode = facingMode === 'user' ? 'environment' : 'user';
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: facingMode } },
        });
        const next = stream.getVideoTracks()[0];
        if (!next) throw new Error('no track');
        next.contentHint = 'motion';
        next.enabled = cameraTrack.enabled;
        const wasEnabled = next.enabled;
        if (videoSender) await videoSender.replaceTrack(next);
        const old = cameraTrack;
        const local = new MediaStream([
          ...(s.localStream?.getAudioTracks() || []),
          next,
        ]);
        s.localStream?.removeTrack(old);
        try { old.stop(); } catch { /* noop */ }
        cameraTrack = next;
        syncLocalState({ localStream: local, camOff: !wasEnabled });
      } catch (e) {
        facingMode = prevFacing;
        onEvent('call-error', { error: 'Вторая камера недоступна' });
      }
    },

    toggleSpeaker() {
      const next = !s.speaker;
      update({ speaker: next });
      try { window.LiteChatAndroid?.setAudioCallMode?.(s.phase !== 'idle', next); } catch { /* noop */ }
    },

    async toggleScreenShare() {
      if (s.phase !== 'active' && s.phase !== 'connecting') return;
      if (s.sharing) return this.stopScreenShare();
      if (!navigator.mediaDevices?.getDisplayMedia) {
        onEvent('call-error', { error: 'Показ экрана доступен на ПК (Windows/браузер). На телефоне можно смотреть экран друга.' });
        return;
      }
      let screenStream;
      try {
        const hd = !!isPremium?.();
        screenStream = await navigator.mediaDevices.getDisplayMedia({
          video: hd
            ? { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 60 } }
            : { frameRate: { ideal: 15, max: 24 } },
          audio: false,
        });
      } catch (e) {
        if (e && e.name !== 'NotAllowedError' && e.name !== 'AbortError') {
          onEvent('call-error', { error: `Не удалось начать показ экрана: ${e.message || e.name}` });
        }
        return;
      }
      if (!pc || (s.phase !== 'active' && s.phase !== 'connecting')) {
        stopStream(screenStream);
        return;
      }
      const track = screenStream.getVideoTracks()[0];
      if (!track) return;
      track.contentHint = 'detail';
      if (cameraTrack) cameraTrack.enabled = false;
      try {
        if (videoSender) await videoSender.replaceTrack(track);
        else videoSender = pc.addTrack(track, screenStream);
        if (isPremium?.() && videoSender?.getParameters && videoSender?.setParameters) {
          const params = videoSender.getParameters();
          if (params && Array.isArray(params.encodings) && params.encodings.length) {
            params.encodings[0].maxBitrate = 6_000_000;
            params.encodings[0].maxFramerate = 60;
            await videoSender.setParameters(params).catch(() => {});
          }
        }
      } catch (e) {
        stopStream(screenStream);
        onEvent('call-error', { error: 'Не удалось передать видеопоток экрана' });
        return;
      }
      track.onended = () => { if (s.sharing) this.stopScreenShare(); };
        syncLocalState({ sharing: true, hdSharing: !!isPremium?.(), camOff: true, previewStream: screenStream });
      await sendSig('screen', { on: true, cam: true });
    },

    async stopScreenShare() {
      if (!s.sharing) return;
      const current = videoSender?.track;
      if (current) { current.onended = null; }
      stopStream(s.previewStream);
      if (cameraTrack && cameraTrack.readyState === 'live') {
        cameraTrack.enabled = true;
        if (videoSender) await videoSender.replaceTrack(cameraTrack);
        syncLocalState({ sharing: false, hdSharing: false, camOff: false, previewStream: null });
        await sendSig('screen', { on: false, cam: true });
      } else {
        // Audio-only call: remove the added video sender so remote leaves screen-share mode cleanly.
        if (videoSender && pc) {
          try { pc.removeTrack(videoSender); } catch { /* noop */ }
          videoSender = null;
        }
        syncLocalState({ sharing: false, hdSharing: false, camOff: true, previewStream: null });
        await sendSig('screen', { on: false, cam: false });
      }
    },
  };
}
