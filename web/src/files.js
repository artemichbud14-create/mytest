import { MAX_FILE_SIZE, bytesToHex, formatBytes, randomBytes, sanitizeFilename } from './core.js';
import { getBlob, putBlob } from './idb.js';

const objectUrls = new Map(); // cacheKey -> objectURL
const pendingSaves = new Map(); // reqId -> { bytes, filename, mime, resolve, reject, timer }

function toStdBase64UrlSafe(b64url) {
  let s = b64url.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return s;
}

function bytesToBase64(bytes) {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function detectFileKind(file, forceVoice = false) {
  if (forceVoice) return 'voice';
  const mime = String(file.type || '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('bad image'));
    img.src = src;
  });
}

/** Create compact JPEG thumbnail + original dimensions for image files. */
export async function makeImageMeta(bytes, mime) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined') return {};
  let url;
  try {
    const blob = new Blob([bytes], { type: mime });
    url = URL.createObjectURL(blob);
    const img = await Promise.race([
      loadImage(url),
      new Promise((_, rej) => setTimeout(() => rej(new Error('img timeout')), 2500)),
    ]);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h || mime === 'image/svg+xml' || mime === 'image/gif') return { w, h };
    for (const [maxSide, quality] of [[260, 0.68], [180, 0.55]]) {
      const scale = Math.min(1, maxSide / Math.max(w, h));
      const cw = Math.max(1, Math.round(w * scale));
      const ch = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#1c1f2b';
      ctx.fillRect(0, 0, cw, ch);
      ctx.drawImage(img, 0, 0, cw, ch);
      const thumb = canvas.toDataURL('image/jpeg', quality);
      if (thumb.length <= 15_000) return { w, h, thumb };
    }
    return { w, h };
  } catch {
    return {};
  } finally {
    if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** Read duration (and video dimensions) for audio/video files without hanging. */
export async function probeMediaMeta(bytes, mime, kind) {
  if (typeof document === 'undefined' || !['audio', 'video'].includes(kind)) return {};
  let url;
  try {
    url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const el = document.createElement(kind === 'video' ? 'video' : 'audio');
    el.preload = 'metadata';
    el.muted = true;
    const meta = await new Promise((resolve) => {
      const t = setTimeout(() => resolve({}), 2500);
      el.onloadedmetadata = () => {
        clearTimeout(t);
        resolve({
          dur: Number.isFinite(el.duration) ? el.duration : undefined,
          w: el.videoWidth || undefined,
          h: el.videoHeight || undefined,
        });
      };
      el.onerror = () => { clearTimeout(t); resolve({}); };
      el.src = url;
    });
    el.removeAttribute('src');
    return meta;
  } catch {
    return {};
  } finally {
    if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function writeChunksNative(reqId, bytes) {
  const step = 384 * 1024; // 384 KiB -> 512 KiB base64 per bridge call (safe for Android Binder)
  let n = 0;
  for (let i = 0; i < bytes.length; i += step) {
    const b64 = bytesToBase64(bytes.subarray(i, Math.min(bytes.length, i + step)));
    if (window.LiteChatAndroid) {
      const ok = window.LiteChatAndroid.writeFileChunk(reqId, b64);
      if (ok === false) throw new Error('Ошибка записи файла');
    } else {
      window.chrome.webview.postMessage({ type: 'saveFileChunk', reqId, d: b64 });
      if (++n % 4 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  }
  if (window.LiteChatAndroid) {
    return window.LiteChatAndroid.finishSaveFile(reqId) !== false;
  }
  window.chrome.webview.postMessage({ type: 'saveFileEnd', reqId });
  return true;
}

/** Save bytes to user's device via browser download or native Save dialog. */
export function saveBlobToDevice(bytes, filename, mime = 'application/octet-stream') {
  const name = sanitizeFilename(filename);
  const isAndroid = typeof window.LiteChatAndroid !== 'undefined' && !!window.LiteChatAndroid.beginSaveFile;
  const isWindows = typeof window.chrome !== 'undefined' && !!window.chrome.webview;

  if (!isAndroid && !isWindows) {
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return Promise.resolve(true);
  }

  if (pendingSaves.size > 0) {
    return Promise.reject(new Error('Дождитесь завершения текущего сохранения'));
  }
  const reqId = bytesToHex(randomBytes(8));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingSaves.delete(reqId);
      reject(new Error('Время ожидания сохранения истекло'));
    }, 5 * 60_000);
    pendingSaves.set(reqId, { bytes, filename: name, mime, resolve, reject, timer });
    if (isAndroid) {
      window.LiteChatAndroid.beginSaveFile(reqId, name, mime);
    } else {
      window.chrome.webview.postMessage({ type: 'saveFileBegin', reqId, filename: name, size: bytes.length, mime });
    }
  });
}

export async function onNativeSaveReady(reqId, ok) {
  const entry = pendingSaves.get(reqId);
  if (!entry) return;
  if (!ok) {
    clearTimeout(entry.timer);
    pendingSaves.delete(reqId);
    entry.resolve(false);
    return;
  }
  try {
    await writeChunksNative(reqId, entry.bytes);
    if (window.LiteChatAndroid) {
      clearTimeout(entry.timer);
      pendingSaves.delete(reqId);
      entry.resolve(true);
    }
    // On Windows we wait for 'fileSaved' confirmation from host.
  } catch (e) {
    clearTimeout(entry.timer);
    pendingSaves.delete(reqId);
    if (window.chrome?.webview) window.chrome.webview.postMessage({ type: 'saveFileCancel', reqId });
    if (window.LiteChatAndroid?.cancelSaveFile) window.LiteChatAndroid.cancelSaveFile(reqId);
    entry.reject(e);
  }
}

if (typeof window !== 'undefined') {
  window.__litechatOnSaveReady = (reqId, ok) => { onNativeSaveReady(reqId, !!ok); };
}

export function handleNativeFileMessage(data) {
  if (!data || typeof data !== 'object') return;
  if (data.type === 'saveFileReady') {
    onNativeSaveReady(data.reqId, !!data.ok);
  } else if (data.type === 'fileSaved') {
    const entry = pendingSaves.get(data.reqId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingSaves.delete(data.reqId);
    if (data.ok) entry.resolve(true);
    else entry.reject(new Error(data.error || 'Не удалось сохранить файл'));
  }
}

export function createFileManager({ engine, onEvent = () => {}, getLimits = null }) {
  const inflight = new Set(); // `${friendCode}:${fileId}`

  function cacheKey(friendCode, att) {
    return engine.blobCacheKey(friendCode, att.fileId);
  }

  function getObjectUrl(friendCode, att, record) {
    const key = cacheKey(friendCode, att);
    if (objectUrls.has(key)) return objectUrls.get(key);
    if (typeof URL === 'undefined' || typeof Blob === 'undefined' || !URL.createObjectURL) return null;
    const url = URL.createObjectURL(new Blob([record.bytes], { type: record.mime || att.mime }));
    objectUrls.set(key, url);
    return url;
  }

  return {
    async getCachedUrl(friendCode, att) {
      const rec = await getBlob(cacheKey(friendCode, att));
      if (!rec) return null;
      return getObjectUrl(friendCode, att, rec);
    },

    async hasCached(friendCode, att) {
      return !!(await getBlob(cacheKey(friendCode, att)));
    },

    isDownloading(friendCode, att) {
      return inflight.has(`${friendCode}:${att.fileId}`);
    },

    /** Download chunks if needed, cache in IndexedDB, return playable object URL. */
    async ensure(friendCode, att, { force = false } = {}) {
      const key = cacheKey(friendCode, att);
      const cached = await getBlob(key);
      if (cached) return getObjectUrl(friendCode, att, cached);
      const id = `${friendCode}:${att.fileId}`;
      if (inflight.has(id) && !force) return null;
      inflight.add(id);
      onEvent('file-progress', { friendCode, fileId: att.fileId, progress: 0, state: 'downloading' });
      try {
        const bytes = await engine.downloadFile(friendCode, att, {
          onProgress: (p) => onEvent('file-progress', { friendCode, fileId: att.fileId, progress: p, state: 'downloading' }),
        });
        const rec = { bytes, mime: att.mime };
        await putBlob(key, bytes, att.mime);
        onEvent('file-ready', { friendCode, fileId: att.fileId });
        return getObjectUrl(friendCode, att, rec);
      } catch (e) {
        onEvent('file-error', { friendCode, fileId: att.fileId, error: e.message || 'Ошибка загрузки' });
        throw e;
      } finally {
        inflight.delete(id);
      }
    },

    /** Download (if needed) and save to disk via native dialog / browser download. */
    async save(friendCode, att) {
      const key = cacheKey(friendCode, att);
      let rec = await getBlob(key);
      if (!rec) {
        await this.ensure(friendCode, att);
        rec = await getBlob(key);
      }
      if (!rec) throw new Error('Файл ещё загружается…');
      return saveBlobToDevice(rec.bytes, att.name, att.mime);
    },

    /**
     * Prepare metadata (thumbnail/duration), upload chunks with progress and send
     * chat message. Files are sent sequentially to stay gentle on public brokers.
     */
    async sendFiles(friendCode, items, { caption = '', onItemState } = {}) {
      const results = [];
      const list = Array.from(items || []);
      if (!list.length) {
        if (caption.trim()) results.push(await engine.sendMessage(friendCode, caption));
        return results;
      }
      for (let idx = 0; idx < list.length; idx++) {
        const item = list[idx];
        const file = item.file || item.blob;
        const tempId = `up_${bytesToHex(randomBytes(6))}`;
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const maxBytes = getLimits?.().maxFileSize || MAX_FILE_SIZE;
          if (bytes.length > maxBytes) {
            const limitMb = Math.round(maxBytes / (1024 * 1024));
            throw new Error(maxBytes > MAX_FILE_SIZE
              ? `«${file.name || 'Файл'}» больше лимита ${limitMb} МБ (${formatBytes(bytes.length)})`
              : `«${file.name || 'Файл'}» больше ${limitMb} МБ (${formatBytes(bytes.length)}). С 👑 Premium — до 50 МБ`);
          }
          const kind = item.kind || detectFileKind(file, !!item.voice);
          const mime = file.type || item.mime || 'application/octet-stream';
          onItemState?.({ tempId, state: 'preparing', name: file.name, progress: 0 });
          let meta = { dur: item.dur };
          if (kind === 'image') meta = { ...meta, ...(await makeImageMeta(bytes, mime)) };
          else if (kind === 'video' || kind === 'audio') meta = { ...meta, ...(await probeMediaMeta(bytes, mime, kind)) };

          const name = sanitizeFilename(
            item.name || file.name || (kind === 'voice' ? `Голосовое.${mime.includes('mp4') ? 'm4a' : 'webm'}` : 'file'),
          );
          const sendCaption = idx === list.length - 1 ? caption : '';
          const { message, att } = await engine.sendAttachment(
            friendCode,
            bytes,
            { kind, name, mime, ...meta },
            {
              caption: sendCaption,
              onProgress: (p) => onItemState?.({ tempId, state: 'uploading', name, progress: p, kind, size: bytes.length }),
            },
          );
          await putBlob(cacheKey(friendCode, att), bytes, mime);
          onItemState?.({ tempId, state: 'done', progress: 1, messageId: message?.id });
          results.push(message);
        } catch (e) {
          onItemState?.({ tempId, state: 'error', error: e.message || 'Не удалось отправить файл' });
          onEvent('send-error', { friendCode, error: e.message || 'Не удалось отправить файл' });
        }
      }
      return results;
    },
  };
}
