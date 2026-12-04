import { bytesToHex, randomBytes } from './core.js';

const RING_TIMEOUT_MS = 45_000;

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

export function createCallManager({ engine, getIceServers, onState = () => {}, onEvent = () => {} }) {
  const ringer = createRinger();
  let pc = null;
  let polite = false;
  let makingOffer = false;
  let ignoreOffer = false;
  let isSettingRemoteAnswerPending = false;
  let accepted = false;
  let pendingCandidates = [];
  let inviteInterval = null;
  let timeoutTimer = null;
  let durationInterval = null;
  let iceRestarted = false;
  let cameraTrack = null;
  let audioSender = null;
  let videoSender = null;
  let facingMode = 'user';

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
      remoteSharing: false,
      hasRemoteVideo: false,
      speaker: true,
      canFlip: false,
      startedAt: null,
      durationSec: 0,
      statusText: '',
      localStream: null,
      remoteStream: null,
      previewStream: null,
      notice: '',
    };
  }

  function update(patch) {
    s = { ...s, ...patch };
    onState(s);
  }

  async function sendSig(op, extra = {}, urgent = true) {
    if (!s.callId || !s.friendCode) return false;
    return engine.sendCallSignal(s.friendCode, { id: s.callId, op, ...extra }, { urgent });
  }

  async function acquireMedia(video) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Микрофон/камера недоступны в этом окружении');
    }
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (video) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio,
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode },
        });
        return { stream, video: true, notice: '' };
      } catch (e) {
        // Camera busy/denied: try audio-only so the call still goes through.
        const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
        return { stream, video: false, notice: 'Камера недоступна — звонок продолжится только со звуком' };
      }
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    return { stream, video: false, notice: '' };
  }

  function createPeerConnection() {
    const conn = new RTCPeerConnection({ iceServers: getIceServers(), iceCandidatePoolSize: 2 });
    pc = conn;
    pendingCandidates = [];

    conn.onicecandidate = (e) => {
      if (e.candidate) sendSig('ice', { cand: e.candidate.toJSON() }, false);
    };

    conn.onnegotiationneeded = async () => {
      if (!accepted) return;
      try {
        makingOffer = true;
        await conn.setLocalDescription();
        await sendSig('sdp', { sdp: conn.localDescription });
      } catch (e) {
        console.warn('negotiation failed', e);
      } finally {
        makingOffer = false;
      }
    };

    conn.ontrack = (e) => {
      const remote = s.remoteStream || new MediaStream();
      if (e.streams && e.streams[0]) {
        for (const track of e.streams[0].getTracks()) {
          if (!remote.getTracks().some((t) => t.id === track.id)) remote.addTrack(track);
        }
      } else if (!remote.getTracks().some((t) => t.id === e.track.id)) {
        remote.addTrack(e.track);
      }
      const syncVideo = () => {
        const vids = remote.getVideoTracks();
        update({ remoteStream: remote, hasRemoteVideo: vids.some((t) => t.readyState === 'live' && !t.muted) });
      };
      e.track.onunmute = syncVideo;
      e.track.onmute = syncVideo;
      e.track.onended = syncVideo;
      syncVideo();
      if (s.phase !== 'active') markConnected();
    };

    conn.oniceconnectionstatechange = () => {
      const st = conn.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        markConnected();
      } else if (st === 'failed') {
        if (!polite && !iceRestarted && accepted && conn.signalingState === 'stable') {
          iceRestarted = true;
          update({ statusText: 'Восстановление связи…' });
          (async () => {
            makingOffer = true;
            await conn.setLocalDescription({ iceRestart: true });
            await sendSig('sdp', { sdp: conn.localDescription });
            makingOffer = false;
          })().catch(() => endCall({ reason: 'failed' }));
        } else {
          endCall({ reason: 'failed', remote: true });
        }
      } else if (st === 'disconnected' && s.phase === 'active') {
        update({ statusText: 'Связь прервалась, переподключение…' });
      }
    };
    return conn;
  }

  function markConnected() {
    if (s.phase === 'active') return;
    if (inviteInterval) { clearInterval(inviteInterval); inviteInterval = null; }
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    ringer.stop();
    const startedAt = s.startedAt || Date.now();
    update({ phase: 'active', startedAt, statusText: '', notice: s.notice });
    setNativeCallMode(true);
    if (!durationInterval) {
      durationInterval = setInterval(() => {
        if (s.startedAt) update({ durationSec: Math.floor((Date.now() - s.startedAt) / 1000) });
      }, 1000);
    }
  }

  function setNativeCallMode(on) {
    try {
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
  }

  function cleanup() {
    ringer.stop();
    if (inviteInterval) { clearInterval(inviteInterval); inviteInterval = null; }
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    if (durationInterval) { clearInterval(durationInterval); durationInterval = null; }
    setNativeCallMode(false);
    stopStream(s.localStream);
    stopStream(s.remoteStream);
    stopStream(s.previewStream);
    cameraTrack = null;
    audioSender = null;
    videoSender = null;
    accepted = false;
    makingOffer = false;
    ignoreOffer = false;
    iceRestarted = false;
    if (pc) {
      try { pc.close(); } catch { /* noop */ }
      pc = null;
    }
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
      toastText = `Звонок завершён`;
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
      if (direction === 'out') await writeCallLog(remote ? 'cancelled' : 'cancelled', 0, friendCode);
      else if (remote) toastText = 'Пропущенный звонок';
      toastText = direction === 'in' && remote ? 'Пропущенный звонок' : 'Вызов отменён';
    }
    cleanup();
    onEvent('call-ended', { friendCode, reason, durationSec, wasActive, toastText });
  }

  return {
    get state() { return s; },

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

      const invite = () => sendSig('invite', { video: media.video, name: engine.identity?.name });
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
      addLocalTracks(conn, media.stream);
      accepted = true;
      update({
        localStream: media.stream,
        video: media.video || s.incomingVideo,
        notice: media.notice,
        statusText: 'Соединение…',
      });
      setNativeCallMode(true);
      await sendSig('accept', { video: media.video });
      // Flush any ICE candidates that arrived before accept
      for (const c of pendingCandidates.splice(0)) {
        try { await conn.addIceCandidate(c); } catch { /* ignore */ }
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
            cleanup();
            onEvent('call-ended', { friendCode, reason: 'missed', toastText: 'Пропущенный звонок' });
          }
        }, RING_TIMEOUT_MS + 5000);
        return;
      }

      if (!s.callId || sig.id !== s.callId || friendCode !== s.friendCode) return;

      if (sig.op === 'ringing') {
        if (s.phase === 'outgoing') update({ statusText: 'Гудки…' });
      } else if (sig.op === 'accept') {
        if (s.direction !== 'out' || accepted) return;
        if (inviteInterval) { clearInterval(inviteInterval); inviteInterval = null; }
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
        ringer.stop();
        accepted = true;
        update({ phase: 'connecting', statusText: 'Соединение…' });
        setNativeCallMode(true);
        try {
          makingOffer = true;
          await pc.setLocalDescription();
          await sendSig('sdp', { sdp: pc.localDescription });
        } catch (e) {
          await endCall({ reason: 'failed' });
        } finally {
          makingOffer = false;
        }
      } else if (sig.op === 'reject') {
        await endCall({ reason: sig.reason === 'busy' ? 'busy' : 'declined', remote: true });
      } else if (sig.op === 'end') {
        await endCall({ reason: sig.reason || 'hangup', remote: true });
      } else if (sig.op === 'screen') {
        update({ remoteSharing: !!sig.on });
      } else if (sig.op === 'sdp' && pc) {
        try {
          const desc = sig.sdp;
          if (!desc) return;
          const readyForOffer = !makingOffer && (pc.signalingState === 'stable' || isSettingRemoteAnswerPending);
          const offerCollision = desc.type === 'offer' && !readyForOffer;
          ignoreOffer = !polite && offerCollision;
          if (ignoreOffer) return;
          isSettingRemoteAnswerPending = desc.type === 'answer';
          await pc.setRemoteDescription(desc);
          isSettingRemoteAnswerPending = false;
          if (desc.type === 'offer') {
            await pc.setLocalDescription();
            await sendSig('sdp', { sdp: pc.localDescription });
          }
          for (const c of pendingCandidates.splice(0)) {
            try { await pc.addIceCandidate(c); } catch { /* ignore */ }
          }
        } catch (e) {
          console.warn('SDP handling error', e);
        }
      } else if (sig.op === 'ice' && pc && sig.cand) {
        if (!pc.remoteDescription || !pc.remoteDescription.type) {
          pendingCandidates.push(sig.cand);
          return;
        }
        try {
          await pc.addIceCandidate(sig.cand);
        } catch (e) {
          if (!ignoreOffer) console.warn('ICE add error', e);
        }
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
        update({ camOff: !enable, video: s.video || enable });
        return;
      }
      // Enable camera mid-call during an audio call.
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode },
        });
        cameraTrack = stream.getVideoTracks()[0];
        cameraTrack.contentHint = 'motion';
        s.localStream?.addTrack(cameraTrack);
        if (videoSender) await videoSender.replaceTrack(cameraTrack);
        else if (pc) videoSender = pc.addTrack(cameraTrack, s.localStream || stream);
        update({ camOff: false, video: true, localStream: s.localStream });
      } catch {
        onEvent('call-error', { error: 'Не удалось включить камеру' });
      }
    },

    async flipCamera() {
      if (!cameraTrack || s.sharing) return;
      facingMode = facingMode === 'user' ? 'environment' : 'user';
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facingMode } } });
        const next = stream.getVideoTracks()[0];
        next.contentHint = 'motion';
        cameraTrack.stop();
        s.localStream?.removeTrack(cameraTrack);
        s.localStream?.addTrack(next);
        cameraTrack = next;
        if (videoSender) await videoSender.replaceTrack(next);
        update({ localStream: s.localStream });
      } catch {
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
        screenStream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 15, max: 24 } },
          audio: false,
        });
      } catch {
        return; // user cancelled picker
      }
      const track = screenStream.getVideoTracks()[0];
      if (!track || !pc) return;
      track.contentHint = 'detail';
      if (cameraTrack) cameraTrack.enabled = false;
      if (videoSender) await videoSender.replaceTrack(track);
      else videoSender = pc.addTrack(track, screenStream);
      track.onended = () => { if (s.sharing) this.stopScreenShare(); };
      update({ sharing: true, camOff: true, previewStream: screenStream });
      await sendSig('screen', { on: true });
    },

    async stopScreenShare() {
      if (!s.sharing) return;
      const current = videoSender?.track;
      if (current) { current.onended = null; try { current.stop(); } catch { /* noop */ } }
      if (cameraTrack) {
        cameraTrack.enabled = true;
        await videoSender?.replaceTrack(cameraTrack);
        update({ sharing: false, camOff: false, previewStream: null });
      } else if (videoSender) {
        await videoSender.replaceTrack(null);
        update({ sharing: false, previewStream: null });
      }
      await sendSig('screen', { on: false });
    },
  };
}
