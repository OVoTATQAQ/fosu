import fs from 'node:fs';
import {
  applyRate,
  getActiveOverrides,
  getBeatmapInfo,
  loadConfig,
  restoreBeatmap,
  startCollectionSyncWatcher,
} from './manager.js';
import { getNowPlaying } from './nowPlaying.js';
import { getHotkeyStatus, startGlobalHotkeys, stopGlobalHotkeys } from './hotkeys.js';

function roundRate(val) {
  const n = Math.max(0.25, Math.min(4.0, Number(val) || 1.0));
  return Math.round(n * 100) / 100;
}

function pickBestScore(scores, rate, keepPitch) {
  if (!Array.isArray(scores) || scores.length === 0) return null;
  const r = roundRate(rate);
  let best = null;
  for (const s of scores) {
    if (roundRate(s.rate) !== r) continue;
    if (r !== 1.0) {
      const sKp = typeof s.rateLabel === 'string' && s.rateLabel.includes('保持音调');
      if (sKp !== Boolean(keepPitch)) continue;
    }
    if (!best || s.accuracy > best.accuracy || (s.accuracy === best.accuracy && s.score > best.score)) {
      best = s;
    }
  }
  if (!best) return null;
  return {
    accuracy: best.accuracy,
    score: best.score,
    maxCombo: best.maxCombo,
    countMiss: best.countMiss,
  };
}

function buildBeatmapSummary(osuPath, targetRate, keepPitch) {
  if (!osuPath || !fs.existsSync(osuPath)) return null;
  try {
    const info = getBeatmapInfo(osuPath);
    const m = info.meta || {};
    const activeVer = info.versions.find((v) => v.rateKey === info.activeRateKey);
    return {
      path: info.path,
      filename: info.filename,
      title: m.titleUnicode || m.title || info.filename,
      artist: m.artistUnicode || m.artist || '',
      version: m.version || '',
      mode: m.mode,
      activeRate: info.activeRate,
      activeRateKey: info.activeRateKey,
      activeKeepPitch: activeVer ? Boolean(activeVer.keepPitch) : false,
      versionCount: info.versions.length,
      versions: info.versions.map((v) => ({
        rate: v.rate,
        rateLabel: v.rateLabel,
        keepPitch: v.keepPitch,
        scaleArOd: v.scaleArOd,
      })),
      bestActiveScore: pickBestScore(info.scores, info.activeRate, activeVer?.keepPitch),
      bestTargetScore: pickBestScore(info.scores, targetRate, keepPitch),
    };
  } catch {
    return null;
  }
}

export function createHudController() {
  const initialCfg = loadConfig();
  const state = {
    targetRate: 1.20,
    keepPitch: Boolean(initialCfg.keepPitch),
    scaleArOd: Boolean(initialCfg.scaleArOd),
    inPlace: true,
    busy: false,
    messageZh: '',
    messageEn: '',
    messageType: '',
    messageAt: 0,
    lastInteractionAt: 0,
    currentPath: null,
    currentRawPath: null,
    nowPlayingSource: 'none',
    seq: 0,
  };

  const sseClients = new Set();
  let syncTimer = null;
  let syncInFlight = false;

  function setMessage(zh, en, type = '') {
    state.messageZh = zh;
    state.messageEn = en;
    state.messageType = type;
    state.messageAt = Date.now();
  }

  function getSnapshot() {
    const beatmap = buildBeatmapSummary(state.currentPath, state.targetRate, state.keepPitch);
    return {
      seq: state.seq,
      targetRate: state.targetRate,
      targetRateLabel: `${state.targetRate.toFixed(2)}x`,
      keepPitch: state.keepPitch,
      scaleArOd: state.scaleArOd,
      inPlace: state.inPlace,
      busy: state.busy,
      messageZh: state.messageZh,
      messageEn: state.messageEn,
      messageType: state.messageType,
      messageAt: state.messageAt,
      lastInteractionAt: state.lastInteractionAt,
      currentPath: state.currentPath,
      nowPlayingSource: state.nowPlayingSource,
      activeOverridesCount: getActiveOverrides().length,
      hotkeys: getHotkeyStatus(),
      beatmap,
    };
  }

  function broadcast() {
    state.seq += 1;
    if (sseClients.size === 0) return;
    const payload = `data: ${JSON.stringify(getSnapshot())}\n\n`;
    for (const res of [...sseClients]) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function pollOnce() {
    if (syncInFlight || state.busy) return;
    syncInFlight = true;
    try {
      const np = await getNowPlaying();
      const nextRaw = np.rawPath || np.path || null;
      const changed =
        np.source !== state.nowPlayingSource ||
        (np.path && np.path !== state.currentPath) ||
        (nextRaw && nextRaw !== state.currentRawPath);
      state.nowPlayingSource = np.source || 'none';
      if (np.path) {
        state.currentPath = np.path;
        state.currentRawPath = nextRaw;
      }
      if (changed) {
        broadcast();
      }
    } catch {
      // ignore transient poll error
    } finally {
      syncInFlight = false;
    }
  }

  function ensureSyncLoop() {
    if (sseClients.size > 0 && !syncTimer) {
      pollOnce();
      syncTimer = setInterval(pollOnce, 1000);
    } else if (sseClients.size === 0 && syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  function attachSse(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Private-Network': 'true',
    });
    res.write(`data: ${JSON.stringify(getSnapshot())}\n\n`);
    sseClients.add(res);
    ensureSyncLoop();

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
        ensureSyncLoop();
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
      ensureSyncLoop();
    });
  }

  async function resolveTargetPath(explicitPath, explicitRawPath) {
    if (explicitPath) {
      state.currentPath = explicitPath;
      state.currentRawPath = explicitRawPath || explicitPath;
      return { originalPath: explicitPath, rawPath: state.currentRawPath };
    }
    try {
      const np = await getNowPlaying();
      state.nowPlayingSource = np.source || state.nowPlayingSource;
      if (np.path) {
        state.currentPath = np.path;
        state.currentRawPath = np.rawPath || np.path;
        return { originalPath: np.path, rawPath: state.currentRawPath };
      }
    } catch {
      // fall back to last known path
    }
    return {
      originalPath: state.currentPath,
      rawPath: state.currentRawPath || state.currentPath,
    };
  }

  async function handleAction(action, payload = {}) {
    state.lastInteractionAt = Date.now();

    if (action === 'step') {
      const delta = Number(payload.delta) || 0;
      state.targetRate = roundRate(state.targetRate + delta);
      const rStr = `${state.targetRate.toFixed(2)}x`;
      setMessage(`目标倍速: ${rStr}`, `Target rate: ${rStr}`, '');
      broadcast();
      return getSnapshot();
    }

    if (action === 'setRate') {
      if (payload.rate != null) state.targetRate = roundRate(payload.rate);
      if (typeof payload.keepPitch === 'boolean') state.keepPitch = payload.keepPitch;
      if (typeof payload.scaleArOd === 'boolean') state.scaleArOd = payload.scaleArOd;
      if (typeof payload.inPlace === 'boolean') state.inPlace = payload.inPlace;
      broadcast();
      return getSnapshot();
    }

    if (action === 'togglePitch') {
      state.keepPitch = !state.keepPitch;
      setMessage(
        state.keepPitch ? '音调模式: 保持音调' : '音调模式: 变调 (DT/Etterna)',
        state.keepPitch ? 'Pitch: Keep pitch' : 'Pitch: Shift (DT/Etterna)',
        ''
      );
      broadcast();
      return getSnapshot();
    }

    if (action === 'apply') {
      if (state.busy) return getSnapshot();
      const { originalPath: targetPath, rawPath } = await resolveTargetPath(
        payload.path,
        payload.inPlaceTargetPath
      );
      if (!targetPath || !fs.existsSync(targetPath)) {
        setMessage(
          '未检测到当前谱面（请确认 tosu 已运行或先在网页选谱）',
          'No beatmap detected (check tosu or select a map in web UI)',
          'err'
        );
        broadcast();
        return getSnapshot();
      }

      const rate = payload.rate != null ? roundRate(payload.rate) : state.targetRate;
      const keepPitch = typeof payload.keepPitch === 'boolean' ? payload.keepPitch : state.keepPitch;
      const scaleArOd = typeof payload.scaleArOd === 'boolean' ? payload.scaleArOd : state.scaleArOd;
      const inPlace = typeof payload.inPlace === 'boolean' ? payload.inPlace : state.inPlace;
      state.targetRate = rate;
      state.keepPitch = keepPitch;
      state.scaleArOd = scaleArOd;
      state.inPlace = inPlace;

      state.busy = true;
      const rStr = `${rate.toFixed(2)}x`;
      setMessage(`正在生成 ${rStr}...`, `Generating ${rStr}...`, 'working');
      broadcast();

      try {
        const result = await applyRate(targetPath, rate, {
          keepPitch,
          scaleArOd,
          inPlace,
          inPlaceTargetPath: rawPath,
        });
        state.busy = false;
        if (rate === 1.0) {
          setMessage('已还原 1.00x 原谱', 'Restored 1.00x original', 'ok');
        } else {
          const hintZh = result.audioCached ? '复用缓存' : '新音频';
          const hintEn = result.audioCached ? 'cached' : 'new audio';
          if (result.collectionSync?.pending) {
            startCollectionSyncWatcher();
            setMessage(
              `已应用 ${rStr}（${hintZh}；退出 osu! 后自动同步收藏夹）`,
              `Applied ${rStr} (${hintEn}; collections sync after osu! closes)`,
              'ok'
            );
          } else {
            setMessage(
              `已应用 ${rStr}（${hintZh}，免F5直接进图）`,
              `Applied ${rStr} (${hintEn}, play without F5)`,
              'ok'
            );
          }
        }
        broadcast();
        return getSnapshot();
      } catch (err) {
        state.busy = false;
        setMessage(`失败: ${err.message}`, `Error: ${err.message}`, 'err');
        broadcast();
        return getSnapshot();
      }
    }

    if (action === 'restore') {
      if (state.busy) return getSnapshot();
      const { originalPath: targetPath } = await resolveTargetPath(payload.path);
      if (!targetPath || !fs.existsSync(targetPath)) {
        setMessage('未检测到当前谱面', 'No beatmap detected', 'err');
        broadcast();
        return getSnapshot();
      }
      try {
        const res = restoreBeatmap(targetPath);
        if (res.restored) {
          setMessage(
            `已还原 1.00x 原谱（保留 ${res.keptVersions || 0} 个倍速版）`,
            `Restored 1.00x original (kept ${res.keptVersions || 0} copies)`,
            'ok'
          );
        } else {
          setMessage('当前已是 1.00x 原谱', 'Already 1.00x original', '');
        }
        broadcast();
        return getSnapshot();
      } catch (err) {
        setMessage(`还原失败: ${err.message}`, `Restore failed: ${err.message}`, 'err');
        broadcast();
        return getSnapshot();
      }
    }

    return getSnapshot();
  }

  function syncFromExternal(patch = {}) {
    if (patch.path) {
      state.currentPath = patch.path;
      if (patch.rawPath) state.currentRawPath = patch.rawPath;
      else state.currentRawPath = patch.path;
    }
    if (patch.rate != null) state.targetRate = roundRate(patch.rate);
    if (typeof patch.keepPitch === 'boolean') state.keepPitch = patch.keepPitch;
    if (typeof patch.scaleArOd === 'boolean') state.scaleArOd = patch.scaleArOd;
    if (typeof patch.inPlace === 'boolean') state.inPlace = patch.inPlace;
    if (patch.messageZh || patch.messageEn) {
      setMessage(patch.messageZh || patch.messageEn, patch.messageEn || patch.messageZh, patch.messageType || '');
      state.lastInteractionAt = Date.now();
    }
    broadcast();
  }

  function applyHotkeyConfig(enabled, bindings) {
    if (enabled) {
      startGlobalHotkeys(
        bindings,
        (ev) => {
          handleAction(ev.action, { delta: ev.delta }).catch(() => {});
        },
        () => {
          broadcast();
        }
      );
    } else {
      stopGlobalHotkeys(bindings);
      broadcast();
    }
  }

  function shutdown() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    stopGlobalHotkeys();
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
  }

  return {
    getSnapshot,
    attachSse,
    handleAction,
    syncFromExternal,
    applyHotkeyConfig,
    shutdown,
  };
}
