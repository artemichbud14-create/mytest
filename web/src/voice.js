import { MAX_VOICE_SECONDS } from './core.js';

function pickRecorderMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
  ];
  for (const m of candidates) {
    if (MediaRecorder.isTypeSupported?.(m)) return m;
  }
  return '';
}

export function createVoiceRecorder({ onTick = () => {}, onAutoStop = () => {}, getMaxSeconds = null } = {}) {
  let stream = null;
  let recorder = null;
  let chunks = [];
  let startedAt = 0;
  let tickTimer = null;
  let audioCtx = null;
  let analyser = null;
  let cancelled = false;
  let finishing = null;

  function readLevel() {
    if (!analyser) return 0.3;
    const data = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / data.length) * 3.2);
  }

  function cleanupStream() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (stream) {
      for (const t of stream.getTracks()) { try { t.stop(); } catch { /* noop */ } }
      stream = null;
    }
    if (audioCtx) {
      try { audioCtx.close(); } catch { /* noop */ }
      audioCtx = null;
      analyser = null;
    }
  }

  return {
    get recording() { return !!recorder && recorder.state === 'recording'; },

    async start() {
      if (this.recording) return;
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error('Запись голоса не поддерживается в этом окружении');
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      cancelled = false;
      chunks = [];
      const mime = pickRecorderMime();
      recorder = mime
        ? new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 24_000 })
        : new MediaRecorder(stream);
      recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) {
          audioCtx = new AC();
          const src = audioCtx.createMediaStreamSource(stream);
          analyser = audioCtx.createAnalyser();
          analyser.fftSize = 256;
          src.connect(analyser);
        }
      } catch { /* level meter optional */ }

      startedAt = performance.now();
      recorder.start(250);
      tickTimer = setInterval(() => {
        const sec = (performance.now() - startedAt) / 1000;
        onTick(sec, readLevel());
        const limit = getMaxSeconds?.() || MAX_VOICE_SECONDS;
        if (sec >= limit && recorder?.state === 'recording') {
          onAutoStop();
        }
      }, 100);
    },

    /** Stop and return { blob, bytes, dur, mime, name } (null if cancelled/too short). */
    stop({ discard = false } = {}) {
      if (!recorder) return Promise.resolve(null);
      if (finishing) return finishing;
      cancelled = discard;
      const rec = recorder;
      const dur = (performance.now() - startedAt) / 1000;
      finishing = new Promise((resolve) => {
        const finish = () => {
          cleanupStream();
          recorder = null;
          finishing = null;
          if (cancelled || dur < 0.4) { resolve(null); return; }
          const mime = rec.mimeType || chunks[0]?.type || 'audio/webm';
          const blob = new Blob(chunks, { type: mime });
          chunks = [];
          const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
          resolve({ blob, dur: Math.round(dur * 10) / 10, mime, name: `Голосовое.${ext}` });
        };
        if (rec.state === 'inactive') finish();
        else {
          rec.onstop = finish;
          try { rec.stop(); } catch { finish(); }
        }
      });
      return finishing;
    },

    cancel() { return this.stop({ discard: true }); },
  };
}

/** Single shared audio element: only one voice message plays at a time. */
export function createVoicePlayer({ onUpdate = () => {} } = {}) {
  const audio = typeof Audio !== 'undefined'
    ? new Audio()
    : {
        paused: true, ended: false, currentTime: 0, duration: 0, playbackRate: 1, preload: '', src: '',
        addEventListener() {}, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
      };
  audio.preload = 'metadata';
  let currentKey = null;
  let duration = 0;
  const speeds = new Map();

  const notify = () => {
    if (!currentKey) return;
    onUpdate(currentKey, {
      playing: !audio.paused && !audio.ended,
      current: audio.currentTime || 0,
      duration: duration || audio.duration || 0,
      speed: audio.playbackRate || 1,
    });
  };

  audio.addEventListener('timeupdate', notify);
  audio.addEventListener('play', notify);
  audio.addEventListener('pause', notify);
  audio.addEventListener('ended', () => { audio.currentTime = 0; notify(); });
  audio.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) duration = audio.duration;
    notify();
  });

  return {
    get currentKey() { return currentKey; },
    isPlaying(key) { return currentKey === key && !audio.paused; },
    speed(key) { return speeds.get(key) || 1; },

    async toggle(key, url, fallbackDuration = 0) {
      if (!url) return;
      if (currentKey === key && !audio.paused) {
        audio.pause();
        notify();
        return;
      }
      if (currentKey !== key) {
        currentKey = key;
        duration = fallbackDuration || 0;
        audio.src = url;
        audio.playbackRate = speeds.get(key) || 1;
        audio.currentTime = 0;
      }
      try { await audio.play(); } catch { /* ignore autoplay race */ }
      notify();
    },

    seek(key, fraction) {
      if (currentKey !== key) return;
      const d = duration || audio.duration || 0;
      if (d > 0) {
        audio.currentTime = Math.max(0, Math.min(d - 0.05, d * fraction));
        notify();
      }
    },

    cycleSpeed(key) {
      if (currentKey !== key) return speeds.get(key) || 1;
      const cur = audio.playbackRate || 1;
      const next = cur === 1 ? 1.5 : cur === 1.5 ? 2 : 1;
      audio.playbackRate = next;
      speeds.set(key, next);
      notify();
      return next;
    },

    stop() {
      audio.pause();
      notify();
    },
  };
}
