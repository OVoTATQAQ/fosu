import fs from 'node:fs';
import path from 'node:path';
import {
  applyRate,
  getActiveOverrides,
  getBeatmapInfo,
  getPendingStagedSummary,
  loadConfig,
  markActiveVersionPlayed,
  restoreBeatmap,
  saveConfig,
  startOsuExitWatcher,
  stopOsuExitWatcher,
} from './manager.js';
import { getNowPlaying, parseTosuV2Payload, resolveBeatmapOrigin } from './nowPlaying.js';
import { getHotkeyStatus, startGlobalHotkeys, stopGlobalHotkeys } from './hotkeys.js';
import { logError, logInfo, logWarn } from './logger.js';

function roundRate(val) {
  const n = Math.max(0.25, Math.min(4.0, Number(val) || 1.0));
  return Math.round(n * 100) / 100;
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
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
      activeScaleArOd: activeVer ? Boolean(activeVer.scaleArOd) : false,
      versionCount: info.versions.length,
      versions: info.versions.map((v) => ({
        rate: v.rate,
        rateLabel: v.rateLabel,
        keepPitch: v.keepPitch,
        scaleArOd: v.scaleArOd,
        staged: Boolean(v.staged),
        played: Boolean(v.played),
        keepOnExit: v.keepOnExit !== false,
      })),
      bestActiveScore: pickBestScore(info.scores, info.activeRate, activeVer?.keepPitch),
      bestTargetScore: pickBestScore(info.scores, targetRate, keepPitch),
    };
  } catch {
    return null;
  }
}

export function createHudController(opts = {}) {
  const fetchNowPlaying = typeof opts.getNowPlaying === 'function' ? opts.getNowPlaying : getNowPlaying;
  const pollIntervalMs = Number(opts.pollIntervalMs) > 0 ? Number(opts.pollIntervalMs) : 1000;
  const enableTosuWs =
    opts.enableTosuWs !== undefined
      ? Boolean(opts.enableTosuWs)
      : typeof opts.getNowPlaying !== 'function';
  const tosuWsUrlOverride = opts.tosuWsUrl || null;
  const initialCfg = loadConfig();

  const state = {
    targetRate: 1.20,
    keepPitch: Boolean(initialCfg.keepPitch),
    scaleArOd: Boolean(initialCfg.scaleArOd),
    autoRate: opts.autoRate !== undefined ? Boolean(opts.autoRate) : Boolean(initialCfg.autoRate),
    autoRateDebounceMs:
      opts.autoRateDebounceMs !== undefined
        ? Math.max(0, Number(opts.autoRateDebounceMs) || 0)
        : Math.max(0, Number(initialCfg.autoRateDebounceMs) || 400),
    restoreAfterPlay:
      opts.restoreAfterPlay !== undefined
        ? Boolean(opts.restoreAfterPlay)
        : initialCfg.restoreAfterPlay !== false,
    inPlace: true,
    busy: false,
    autoPending: false,
    wsConnected: false,
    messageZh: '',
    messageEn: '',
    messageType: '',
    messageAt: 0,
    lastInteractionAt: 0,
    currentPath: null,
    currentRawPath: null,
    lastTosuRawPath: null,
    lastStateNumber: null,
    suppressedAutoRawPath: null,
    nowPlayingSource: 'none',
    seq: 0,
  };

  const sseClients = new Set();
  let syncTimer = null;
  let activePoll = null;
  let queuedPoll = null;
  let manualBusy = false;
  let autoBusy = false;
  let activeAutoSeq = 0;
  let autoJobSeq = 0;
  let autoDebounceTimer = null;
  let autoAbortController = null;
  let autoActivePromise = null;
  const autoIdleWaiters = new Set();

  // tosu v2 WebSocket state
  let tosuWs = null;
  let tosuWsReconnectTimer = null;
  let tosuWsReconnectDelay = 2000;
  let lastWsFrameKey = '';
  let isShutDown = false;

  function syncBusyFlag() {
    state.busy = manualBusy || autoBusy;
  }

  function notifyAutoIdleWaiters() {
    if (autoDebounceTimer || autoActivePromise || autoBusy) return;
    for (const resolve of [...autoIdleWaiters]) {
      autoIdleWaiters.delete(resolve);
      resolve();
    }
  }

  function waitForAutoIdle() {
    if (!autoDebounceTimer && !autoActivePromise && !autoBusy) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      autoIdleWaiters.add(resolve);
    });
  }

  function setMessage(zh, en, type = '') {
    state.messageZh = zh;
    state.messageEn = en;
    state.messageType = type;
    state.messageAt = Date.now();
  }

  function getSnapshot() {
    const beatmap = buildBeatmapSummary(state.currentPath, state.targetRate, state.keepPitch);
    const stagedSummary = getPendingStagedSummary();
    return {
      seq: state.seq,
      targetRate: state.targetRate,
      targetRateLabel: `${state.targetRate.toFixed(2)}x`,
      keepPitch: state.keepPitch,
      scaleArOd: state.scaleArOd,
      autoRate: state.autoRate,
      autoPending: state.autoPending,
      restoreAfterPlay: state.restoreAfterPlay,
      wsConnected: state.wsConnected,
      inPlace: state.inPlace,
      busy: state.busy,
      messageZh: state.messageZh,
      messageEn: state.messageEn,
      messageType: state.messageType,
      messageAt: state.messageAt,
      lastInteractionAt: state.lastInteractionAt,
      currentPath: state.currentPath,
      nowPlayingSource: state.nowPlayingSource,
      lastStateNumber: state.lastStateNumber,
      activeOverridesCount: getActiveOverrides().length,
      stagedCount: stagedSummary.keptCount,
      stagedTotal: stagedSummary.totalStaged,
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

  function needSyncLoop() {
    if (isShutDown) return false;
    return (
      sseClients.size > 0 ||
      state.autoRate ||
      getActiveOverrides().length > 0 ||
      getPendingStagedSummary().totalStaged > 0
    );
  }

  function cancelAutoRateJob(reason = '') {
    const hadPending = Boolean(autoDebounceTimer || autoAbortController || state.autoPending);
    autoJobSeq += 1;
    if (autoDebounceTimer) {
      clearTimeout(autoDebounceTimer);
      autoDebounceTimer = null;
    }
    if (autoAbortController) {
      try {
        autoAbortController.abort();
      } catch {
        // ignore
      }
      autoAbortController = null;
    }
    state.autoPending = false;
    if (hadPending && reason) {
      logInfo('hud', 'auto_rate_cancelled', { reason });
    }
    notifyAutoIdleWaiters();
  }

  function restoreAllActiveRuntime(logEvent, extra = {}) {
    let count = 0;
    const restoredFiles = [];
    for (const ov of getActiveOverrides()) {
      const r = restoreBeatmap(ov.originalPath, { materializeStaged: false });
      if (r.restored) {
        count += 1;
        restoredFiles.push(ov.fileName);
        if (logEvent) {
          logInfo('hud', logEvent, {
            restoredFile: ov.fileName,
            deferredMaterialize: true,
            ...extra,
          });
        }
      }
    }
    return { count, restoredFiles };
  }

  function shouldAutoApplyFor(originalPath, rawPath, isGeneratedCopy) {
    if (!state.autoRate) return { ok: false, reason: 'disabled' };
    if (roundRate(state.targetRate) === 1.0) return { ok: false, reason: 'rate_is_1x' };
    if (!originalPath || !rawPath || !fs.existsSync(originalPath)) {
      return { ok: false, reason: 'missing_file' };
    }
    if (state.lastStateNumber !== 5) return { ok: false, reason: 'not_song_select' };

    const rawResolved = path.resolve(rawPath);
    const rawLower = rawResolved.toLowerCase();
    if (state.suppressedAutoRawPath && state.suppressedAutoRawPath === rawLower) {
      return { ok: false, reason: 'suppressed' };
    }

    const generated =
      typeof isGeneratedCopy === 'boolean'
        ? isGeneratedCopy
        : resolveBeatmapOrigin(rawResolved).isGeneratedCopy;
    if (generated) {
      return { ok: false, reason: 'generated_copy' };
    }

    const bm = buildBeatmapSummary(originalPath, state.targetRate, state.keepPitch);
    if (bm && bm.activeRateKey) {
      const expectedScaleArOd = Boolean(state.scaleArOd) && bm.mode !== 3;
      const ov = getActiveOverrides().find(
        (o) => path.resolve(o.originalPath).toLowerCase() === path.resolve(originalPath).toLowerCase()
      );
      const targetMatches =
        ov && path.resolve(ov.overrideTargetPath || ov.originalPath).toLowerCase() === rawLower;
      if (
        targetMatches &&
        roundRate(bm.activeRate) === roundRate(state.targetRate) &&
        Boolean(bm.activeKeepPitch) === Boolean(state.keepPitch) &&
        Boolean(bm.activeScaleArOd) === expectedScaleArOd
      ) {
        return { ok: false, reason: 'already_applied' };
      }
    }

    return { ok: true };
  }

  async function runAutoApply(mySeq, originalPath, rawPath, reason) {
    const prior = autoActivePromise;
    if (prior) {
      try {
        await prior;
      } catch {
        // ignore prior failure/abort
      }
    }
    if (isShutDown || mySeq !== autoJobSeq || !state.autoRate || manualBusy) {
      if (mySeq === autoJobSeq) state.autoPending = false;
      notifyAutoIdleWaiters();
      return;
    }

    const rawLower = path.resolve(rawPath).toLowerCase();
    if (
      state.lastStateNumber !== 5 ||
      (state.lastTosuRawPath && state.lastTosuRawPath.toLowerCase() !== rawLower)
    ) {
      state.autoPending = false;
      notifyAutoIdleWaiters();
      return;
    }

    const controller = new AbortController();
    autoAbortController = controller;
    activeAutoSeq = mySeq;
    autoBusy = true;
    syncBusyFlag();

    const rate = state.targetRate;
    const keepPitch = state.keepPitch;
    const scaleArOd = state.scaleArOd;
    const rStr = `${rate.toFixed(2)}x`;
    setMessage(`自动制作 ${rStr}...`, `Auto-generating ${rStr}...`, 'working');
    broadcast();

    try {
      const result = await applyRate(originalPath, rate, {
        keepPitch,
        scaleArOd,
        inPlace: true,
        inPlaceTargetPath: rawPath,
        autoGenerated: true,
        signal: controller.signal,
        syncCollections: opts.syncCollections,
      });

      if (autoAbortController === controller) autoAbortController = null;
      if (activeAutoSeq === mySeq) {
        autoBusy = false;
        activeAutoSeq = 0;
        syncBusyFlag();
      }

      // Guard against stale completion if user switched maps, entered gameplay, or disabled Auto-Rate
      const stillValid =
        !isShutDown &&
        mySeq === autoJobSeq &&
        state.autoRate &&
        state.lastStateNumber === 5 &&
        (!state.lastTosuRawPath || state.lastTosuRawPath.toLowerCase() === rawLower);

      if (!stillValid) {
        restoreBeatmap(originalPath, { materializeStaged: false });
        logInfo('hud', 'auto_rate_discarded_stale', {
          file: path.basename(originalPath),
          rate,
          reason,
        });
        if (mySeq === autoJobSeq) state.autoPending = false;
        broadcast();
        return;
      }

      state.autoPending = false;
      if (opts.syncCollections !== false && (result.inPlace || result.staged)) {
        startOsuExitWatcher(
          () => {
            broadcast();
            ensureSyncLoop(false);
          },
          { assumeOsuRunning: true }
        );
      }

      const hintZh = result.audioCached ? '缓存' : '新音频';
      const hintEn = result.audioCached ? 'cached' : 'new audio';
      setMessage(
        `自动倍速 ${rStr} 就绪（${hintZh}，打完自动还原）`,
        `Auto-Rate ${rStr} ready (${hintEn}; restores after play)`,
        'ok'
      );
      logInfo('hud', 'auto_rate_applied', {
        file: path.basename(originalPath),
        rate,
        keepPitch,
        audioCached: result.audioCached,
        reason,
      });
      ensureSyncLoop(false);
      broadcast();
    } catch (err) {
      if (autoAbortController === controller) autoAbortController = null;
      if (activeAutoSeq === mySeq) {
        autoBusy = false;
        activeAutoSeq = 0;
        syncBusyFlag();
      }
      if (mySeq === autoJobSeq) state.autoPending = false;

      if (isAbortError(err) || controller.signal.aborted) {
        logInfo('hud', 'auto_rate_aborted', {
          file: path.basename(originalPath),
          rate,
          reason,
        });
        broadcast();
        return;
      }

      logError('hud', 'auto_rate_failed', { originalPath, rate, error: err });
      setMessage(`自动倍速失败: ${err.message}`, `Auto-Rate failed: ${err.message}`, 'err');
      broadcast();
    }
  }

  function scheduleAutoRate(originalPath, rawPath, isGeneratedCopy, reason = 'map_switch') {
    const check = shouldAutoApplyFor(originalPath, rawPath, isGeneratedCopy);
    if (!check.ok) {
      if (check.reason === 'generated_copy' && reason === 'map_switch') {
        setMessage(
          '当前已是永久倍速副本，跳过自动变速',
          'Permanent rate copy selected, skipping Auto-Rate',
          ''
        );
        broadcast();
      }
      return false;
    }

    cancelAutoRateJob();
    const mySeq = ++autoJobSeq;
    const delay = state.autoRateDebounceMs;
    state.autoPending = true;
    const rStr = `${state.targetRate.toFixed(2)}x`;
    setMessage(`自动倍速准备中 ${rStr}...`, `Auto-Rate preparing ${rStr}...`, 'working');
    broadcast();

    const trigger = () => {
      autoDebounceTimer = null;
      const p = runAutoApply(mySeq, originalPath, rawPath, reason).finally(() => {
        if (autoActivePromise === p) autoActivePromise = null;
        notifyAutoIdleWaiters();
      });
      autoActivePromise = p;
    };

    if (delay <= 0) {
      autoDebounceTimer = setTimeout(trigger, 0);
    } else {
      autoDebounceTimer = setTimeout(trigger, delay);
    }
    return true;
  }

  function handleNowPlayingUpdate(np) {
    if (!np || manualBusy || isShutDown) return;

    const nextRaw = np.rawPath || np.path || null;
    const nextStateNumber = typeof np.stateNumber === 'number' ? np.stateNumber : null;
    const isTosu = np.source === 'tosu-v2' || np.source === 'gosumemory';
    const prevState = state.lastStateNumber;
    const prevRawLower = state.lastTosuRawPath ? state.lastTosuRawPath.toLowerCase() : null;
    const nextRawResolved = isTosu && np.rawPath ? path.resolve(np.rawPath) : null;
    const nextRawLower = nextRawResolved ? nextRawResolved.toLowerCase() : null;
    const switchedMap = Boolean(prevRawLower && nextRawLower && prevRawLower !== nextRawLower);
    const stateChanged = nextStateNumber !== prevState;
    const mapChanged = Boolean(nextRaw && nextRaw !== state.currentRawPath);
    const sourceChanged = (np.source || 'none') !== state.nowPlayingSource;
    const firstTosuMap = Boolean(isTosu && !prevRawLower && nextRawLower);
    const isGeneratedCopy =
      typeof np.isGeneratedCopy === 'boolean'
        ? np.isGeneratedCopy
        : Boolean(nextRawResolved && np.path && nextRawLower !== path.resolve(np.path).toLowerCase());

    // Update live tracking state first so downstream helpers read current state
    state.nowPlayingSource = np.source || 'none';
    state.lastStateNumber = nextStateNumber;
    if (nextRawResolved) {
      state.lastTosuRawPath = nextRawResolved;
    }
    if (np.path) {
      state.currentPath = np.path;
      state.currentRawPath = nextRaw;
    }

    let autoRestoredCount = 0;
    let restoredAfterPlay = false;

    // 1. Entering gameplay (state 2): cancel pending auto-rate, mark active override as played
    if (isTosu && nextStateNumber === 2) {
      cancelAutoRateJob('entered_gameplay');
      for (const ov of getActiveOverrides()) {
        const ovTargetLower = path.resolve(ov.overrideTargetPath || ov.originalPath).toLowerCase();
        if (!nextRawLower || ovTargetLower === nextRawLower) {
          const marked = markActiveVersionPlayed(ov.originalPath);
          if (marked.marked && opts.syncCollections !== false) {
            startOsuExitWatcher(
              () => {
                broadcast();
                ensureSyncLoop(false);
              },
              { assumeOsuRunning: true }
            );
          }
        }
      }
    }

    // 2. Exiting gameplay (2 -> 7 Ranking / 2 -> 5 SongSelect / 2 -> 0 Menu):
    // Immediately restore original .osu (bytes + original mtime) while keeping staged copy out of Songs/.
    // Suppresses auto-reapply while cursor remains on this same map (Strategy 2A).
    if (isTosu && prevState === 2 && nextStateNumber !== null && nextStateNumber !== 2) {
      cancelAutoRateJob('exited_gameplay');
      if (state.restoreAfterPlay) {
        const res = restoreAllActiveRuntime('auto_restore_after_play', {
          prevState,
          nextState: nextStateNumber,
        });
        if (res.count > 0) {
          autoRestoredCount += res.count;
          restoredAfterPlay = true;
          state.suppressedAutoRawPath = nextRawLower || prevRawLower;
          console.log(`[fosu] 游玩结束，已还原原谱并保留原时间戳（退出 osu! 后整理倍速副本）: ${res.restoredFiles.join(', ')}`);
          const pendingAfter = getPendingStagedSummary();
          if (opts.syncCollections !== false && (pendingAfter.totalStaged > 0 || pendingAfter.refreshCount > 0)) {
            startOsuExitWatcher(
              () => {
                broadcast();
                ensureSyncLoop(false);
              },
              { assumeOsuRunning: true }
            );
          }
        }
      }
    }

    // 3. Beatmap switched in osu!: clear post-play suppression, cancel stale auto job,
    // restore previous active override without materializing staged .osu into Songs/.
    if (switchedMap) {
      state.suppressedAutoRawPath = null;
      cancelAutoRateJob('map_switched');
      for (const ov of getActiveOverrides()) {
        const ovTargetLower = path.resolve(ov.overrideTargetPath || ov.originalPath).toLowerCase();
        if (ovTargetLower === prevRawLower) {
          const r = restoreBeatmap(ov.originalPath, { materializeStaged: false });
          if (r.restored) {
            autoRestoredCount += 1;
            console.log(`[fosu] 检测到切图，已还原上一张原谱（倍速副本暂存待退出后整理）: ${ov.fileName}`);
            logInfo('hud', 'auto_restore_on_switch', {
              restoredFile: ov.fileName,
              nextFile: path.basename(nextRawResolved),
              stateNumber: nextStateNumber,
              deferredMaterialize: true,
            });
          }
        }
      }
    }

    if (stateChanged || mapChanged || sourceChanged) {
      logInfo('tosu', 'state_transition', {
        source: np.source || 'none',
        prevState,
        state: nextStateNumber,
        file: nextRaw ? path.basename(nextRaw) : null,
        originalFile: np.path ? path.basename(np.path) : null,
        isGeneratedCopy,
        activeOverrides: getActiveOverrides().length,
        stagedTotal: getPendingStagedSummary().totalStaged,
      });
    }

    if (restoredAfterPlay) {
      setMessage(
        '游玩结束已还原原谱（退出 osu! 后整理倍速副本）',
        'Restored original after play (rate copies organize on exit)',
        'ok'
      );
    } else if (autoRestoredCount > 0) {
      setMessage(
        '切图已还原上一张原谱（退出 osu! 后整理倍速副本）',
        'Restored previous map on switch (copies organize on exit)',
        'ok'
      );
    }

    // 4. Auto-Rate trigger when landing on a beatmap in SongSelect (state 5)
    let scheduledAuto = false;
    if (
      state.autoRate &&
      isTosu &&
      nextStateNumber === 5 &&
      np.path &&
      nextRawResolved &&
      (switchedMap || stateChanged || firstTosuMap)
    ) {
      scheduledAuto = scheduleAutoRate(
        np.path,
        nextRawResolved,
        isGeneratedCopy,
        switchedMap ? 'map_switch' : 'song_select'
      );
    }

    const changed = autoRestoredCount > 0 || sourceChanged || mapChanged || stateChanged;
    if (changed && !scheduledAuto) {
      broadcast();
    }
    ensureSyncLoop(false);
  }

  async function runPoll() {
    if (manualBusy || isShutDown || state.wsConnected) return;
    try {
      const np = await fetchNowPlaying();
      if (isShutDown || state.wsConnected) return;
      handleNowPlayingUpdate(np);
    } catch (err) {
      logWarn('hud', 'poll_error', { error: err });
    } finally {
      ensureSyncLoop(false);
    }
  }

  function pollOnce() {
    if (manualBusy || isShutDown) return Promise.resolve();
    if (!activePoll) {
      activePoll = runPoll().finally(() => {
        activePoll = null;
      });
      return activePoll;
    }
    if (!queuedPoll) {
      queuedPoll = activePoll.finally(() => {
        queuedPoll = null;
        return manualBusy || isShutDown ? undefined : pollOnce();
      });
    }
    return queuedPoll;
  }

  function resolveTosuWsUrl() {
    if (tosuWsUrlOverride) return tosuWsUrlOverride;
    const base = (loadConfig().tosuUrl || 'http://127.0.0.1:24050').replace(/\/+$/, '');
    return `${base.replace(/^http/i, 'ws')}/websocket/v2`;
  }

  function closeTosuWs() {
    if (tosuWsReconnectTimer) {
      clearTimeout(tosuWsReconnectTimer);
      tosuWsReconnectTimer = null;
    }
    if (tosuWs) {
      const sock = tosuWs;
      tosuWs = null;
      try {
        sock.onopen = null;
        sock.onmessage = null;
        sock.onclose = null;
        sock.onerror = null;
        sock.close();
      } catch {
        // ignore
      }
    }
    state.wsConnected = false;
    lastWsFrameKey = '';
  }

  function connectTosuWs() {
    if (!enableTosuWs || typeof globalThis.WebSocket !== 'function' || isShutDown) return;
    if (tosuWs || !needSyncLoop()) return;

    const url = resolveTosuWsUrl();
    let sock;
    try {
      sock = new globalThis.WebSocket(url);
    } catch (err) {
      logWarn('tosu', 'ws_init_error', { url, error: err });
      scheduleTosuWsReconnect();
      return;
    }

    tosuWs = sock;
    sock.onopen = () => {
      if (tosuWs !== sock) return;
      state.wsConnected = true;
      tosuWsReconnectDelay = 2000;
      lastWsFrameKey = '';
      logInfo('tosu', 'ws_connected', { url });
      broadcast();
    };
    sock.onmessage = (ev) => {
      if (tosuWs !== sock || isShutDown) return;
      try {
        const raw = typeof ev.data === 'string' ? ev.data : String(ev.data || '');
        const data = JSON.parse(raw);
        const frameKey = `${data?.state?.number ?? ''}|${data?.folders?.songs ?? ''}|${data?.folders?.beatmap ?? ''}|${data?.files?.beatmap ?? ''}`;
        if (frameKey === lastWsFrameKey) return;
        lastWsFrameKey = frameKey;
        const np = parseTosuV2Payload(data, loadConfig().songsDir);
        handleNowPlayingUpdate(np);
      } catch {
        // ignore malformed frames
      }
    };
    sock.onclose = () => {
      if (tosuWs !== sock) return;
      const wasConnected = state.wsConnected;
      tosuWs = null;
      state.wsConnected = false;
      lastWsFrameKey = '';
      if (wasConnected) {
        logInfo('tosu', 'ws_disconnected', { url });
        broadcast();
      }
      scheduleTosuWsReconnect();
    };
    sock.onerror = () => {
      if (tosuWs !== sock) return;
      try {
        sock.close();
      } catch {
        // ignore
      }
    };
  }

  function scheduleTosuWsReconnect() {
    if (!enableTosuWs || isShutDown || !needSyncLoop() || tosuWsReconnectTimer || tosuWs) return;
    const delay = tosuWsReconnectDelay;
    tosuWsReconnectDelay = Math.min(8000, Math.round(tosuWsReconnectDelay * 1.5));
    tosuWsReconnectTimer = setTimeout(() => {
      tosuWsReconnectTimer = null;
      connectTosuWs();
    }, delay);
  }

  function ensureSyncLoop(immediate = false) {
    const need = needSyncLoop();
    if (need) {
      if (enableTosuWs && !tosuWs && !tosuWsReconnectTimer) {
        connectTosuWs();
      }
      if (!syncTimer) {
        if (immediate && !state.wsConnected) pollOnce();
        syncTimer = setInterval(() => {
          if (!state.wsConnected && !activePoll && !manualBusy) pollOnce();
        }, pollIntervalMs);
      }
    } else {
      if (syncTimer) {
        clearInterval(syncTimer);
        syncTimer = null;
      }
      closeTosuWs();
    }
  }

  function ensureStarted() {
    ensureSyncLoop(true);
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
    ensureSyncLoop(true);

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
        ensureSyncLoop(false);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
      ensureSyncLoop(false);
    });
  }

  async function resolveTargetPath(explicitPath, explicitRawPath) {
    if (explicitPath) {
      state.currentPath = explicitPath;
      state.currentRawPath = explicitRawPath || explicitPath;
      return { originalPath: explicitPath, rawPath: state.currentRawPath };
    }
    try {
      const np = await fetchNowPlaying();
      state.nowPlayingSource = np.source || state.nowPlayingSource;
      if (typeof np.stateNumber === 'number') state.lastStateNumber = np.stateNumber;
      if (np.path) {
        state.currentPath = np.path;
        state.currentRawPath = np.rawPath || np.path;
        if ((np.source === 'tosu-v2' || np.source === 'gosumemory') && np.rawPath) {
          state.lastTosuRawPath = path.resolve(np.rawPath);
        }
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

  function reactToRateSettingChange(reason) {
    state.suppressedAutoRawPath = null;
    if (!state.autoRate) return false;
    if (roundRate(state.targetRate) === 1.0) {
      cancelAutoRateJob('rate_set_to_1x');
      const res = restoreAllActiveRuntime('auto_restore_rate_1x');
      if (res.count > 0) {
        setMessage('目标倍速为 1.00x，已还原原谱', 'Target rate 1.00x, restored original', 'ok');
      }
      return false;
    }
    if (state.lastStateNumber === 5 && state.currentPath && state.lastTosuRawPath) {
      return scheduleAutoRate(state.currentPath, state.lastTosuRawPath, null, reason);
    }
    return false;
  }

  async function handleAction(action, payload = {}) {
    state.lastInteractionAt = Date.now();

    if (action === 'step') {
      const delta = Number(payload.delta) || 0;
      state.targetRate = roundRate(state.targetRate + delta);
      const rStr = `${state.targetRate.toFixed(2)}x`;
      setMessage(`目标倍速: ${rStr}`, `Target rate: ${rStr}`, '');
      const scheduled = reactToRateSettingChange('rate_step');
      if (!scheduled) broadcast();
      return getSnapshot();
    }

    if (action === 'setRate') {
      if (payload.rate != null) state.targetRate = roundRate(payload.rate);
      if (typeof payload.keepPitch === 'boolean') state.keepPitch = payload.keepPitch;
      if (typeof payload.scaleArOd === 'boolean') state.scaleArOd = payload.scaleArOd;
      if (typeof payload.inPlace === 'boolean') state.inPlace = payload.inPlace;
      const scheduled = reactToRateSettingChange('set_rate');
      if (!scheduled) broadcast();
      return getSnapshot();
    }

    if (action === 'togglePitch') {
      state.keepPitch = !state.keepPitch;
      setMessage(
        state.keepPitch ? '音调模式: 保持音调' : '音调模式: 变调 (DT/Etterna)',
        state.keepPitch ? 'Pitch: Keep pitch' : 'Pitch: Shift (DT/Etterna)',
        ''
      );
      const scheduled = reactToRateSettingChange('toggle_pitch');
      if (!scheduled) broadcast();
      return getSnapshot();
    }

    if (action === 'toggleAutoRate' || action === 'setAutoRate') {
      const nextEnabled = action === 'toggleAutoRate' ? !state.autoRate : Boolean(payload.enabled);
      state.autoRate = nextEnabled;
      state.suppressedAutoRawPath = null;
      if (!payload.skipSave) {
        try {
          saveConfig({ autoRate: nextEnabled });
        } catch (err) {
          logWarn('hud', 'save_auto_rate_config_failed', { error: err });
        }
      }
      logInfo('hud', 'auto_rate_toggled', { enabled: nextEnabled });

      if (!nextEnabled) {
        cancelAutoRateJob('auto_rate_disabled');
        const res = restoreAllActiveRuntime('auto_restore_on_disable');
        setMessage(
          res.count > 0 ? '自动倍速已关闭，已还原原谱' : '自动倍速模式已关闭',
          res.count > 0 ? 'Auto-Rate OFF (original restored)' : 'Auto-Rate OFF',
          ''
        );
        ensureSyncLoop(false);
        broadcast();
        return getSnapshot();
      }

      setMessage(
        '自动倍速已开启（切图自动制作，打完自动还原）',
        'Auto-Rate ON (applies on switch, restores after play)',
        'ok'
      );
      ensureSyncLoop(true);
      let scheduled = false;
      if (
        state.lastStateNumber === 5 &&
        state.currentPath &&
        state.lastTosuRawPath &&
        roundRate(state.targetRate) !== 1.0
      ) {
        scheduled = scheduleAutoRate(state.currentPath, state.lastTosuRawPath, null, 'auto_rate_enabled');
      }
      if (!scheduled) broadcast();
      return getSnapshot();
    }

    if (action === 'apply') {
      if (manualBusy) return getSnapshot();
      cancelAutoRateJob('manual_apply');
      if (autoActivePromise) {
        try {
          await autoActivePromise;
        } catch {
          // ignore
        }
      }
      state.suppressedAutoRawPath = null;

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

      manualBusy = true;
      syncBusyFlag();
      const rStr = `${rate.toFixed(2)}x`;
      setMessage(`正在生成 ${rStr}...`, `Generating ${rStr}...`, 'working');
      broadcast();

      try {
        const result = await applyRate(targetPath, rate, {
          keepPitch,
          scaleArOd,
          inPlace,
          inPlaceTargetPath: rawPath,
          autoGenerated: false,
          syncCollections: payload.syncCollections,
        });
        manualBusy = false;
        syncBusyFlag();
        if (rate === 1.0) {
          setMessage('已还原 1.00x 原谱', 'Restored 1.00x original', 'ok');
        } else {
          const hintZh = result.audioCached ? '复用缓存' : '新音频';
          const hintEn = result.audioCached ? 'cached' : 'new audio';
          if (
            result.inPlace &&
            rawPath &&
            (state.nowPlayingSource === 'tosu-v2' || state.nowPlayingSource === 'gosumemory')
          ) {
            state.lastTosuRawPath = path.resolve(rawPath);
          }
          if (payload.syncCollections !== false && (result.inPlace || result.staged || result.collectionSync?.pending)) {
            startOsuExitWatcher(
              () => {
                broadcast();
                ensureSyncLoop(false);
              },
              { assumeOsuRunning: Boolean(result.collectionSync?.osuRunning || state.nowPlayingSource !== 'none') }
            );
          }
          if (result.collectionSync?.pending) {
            setMessage(
              `已应用 ${rStr}（${hintZh}；打完还原，退 osu! 整理并同步收藏夹）`,
              `Applied ${rStr} (${hintEn}; restores after play, syncs on exit)`,
              'ok'
            );
          } else {
            setMessage(
              `已应用 ${rStr}（${hintZh}，免F5直接进图；退 osu! 后整理副本）`,
              `Applied ${rStr} (${hintEn}, play without F5; organizes on exit)`,
              'ok'
            );
          }
        }
        ensureSyncLoop(false);
        broadcast();
        return getSnapshot();
      } catch (err) {
        manualBusy = false;
        syncBusyFlag();
        logError('hud', 'apply_failed', { targetPath, rate, error: err });
        setMessage(`失败: ${err.message}`, `Error: ${err.message}`, 'err');
        broadcast();
        return getSnapshot();
      }
    }

    if (action === 'restore') {
      if (manualBusy) return getSnapshot();
      cancelAutoRateJob('manual_restore');
      const { originalPath: targetPath, rawPath } = await resolveTargetPath(payload.path);
      if (!targetPath || !fs.existsSync(targetPath)) {
        setMessage('未检测到当前谱面', 'No beatmap detected', 'err');
        broadcast();
        return getSnapshot();
      }
      // Prevent Auto-Rate from immediately overriding back after an explicit manual F7 restore
      if (rawPath) {
        state.suppressedAutoRawPath = path.resolve(rawPath).toLowerCase();
      }
      try {
        const res = restoreBeatmap(targetPath, { materializeStaged: false });
        if (res.restored) {
          setMessage(
            `已还原 1.00x 原谱（退出 osu! 后整理倍速副本）`,
            `Restored 1.00x original (copies organize on exit)`,
            'ok'
          );
        } else {
          setMessage('当前已是 1.00x 原谱', 'Already 1.00x original', '');
        }
        ensureSyncLoop(false);
        broadcast();
        return getSnapshot();
      } catch (err) {
        logError('hud', 'restore_failed', { targetPath, error: err });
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
    if (patch.fromTosu && patch.rawPath) {
      state.lastTosuRawPath = path.resolve(patch.rawPath);
    }
    if (patch.rate != null) state.targetRate = roundRate(patch.rate);
    if (typeof patch.keepPitch === 'boolean') state.keepPitch = patch.keepPitch;
    if (typeof patch.scaleArOd === 'boolean') state.scaleArOd = patch.scaleArOd;
    if (typeof patch.inPlace === 'boolean') state.inPlace = patch.inPlace;
    if (typeof patch.autoRateDebounceMs === 'number' && Number.isFinite(patch.autoRateDebounceMs)) {
      state.autoRateDebounceMs = Math.max(0, patch.autoRateDebounceMs);
    }
    if (typeof patch.restoreAfterPlay === 'boolean') {
      state.restoreAfterPlay = patch.restoreAfterPlay;
    }
    if (patch.messageZh || patch.messageEn) {
      setMessage(patch.messageZh || patch.messageEn, patch.messageEn || patch.messageZh, patch.messageType || '');
      state.lastInteractionAt = Date.now();
    }
    ensureSyncLoop(false);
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
    isShutDown = true;
    cancelAutoRateJob('shutdown');
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    closeTosuWs();
    stopOsuExitWatcher();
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
    pollOnce,
    ensureStarted,
    waitForAutoIdle,
    shutdown,
  };
}
