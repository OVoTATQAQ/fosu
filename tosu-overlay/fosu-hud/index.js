import WebSocketManager from './js/socket.js';

const params = new URLSearchParams(window.location.search);
const isFosuPreview =
  window.location.pathname === '/hud' || window.location.pathname.startsWith('/hud/');
const hasTosuCounterPath =
  typeof window.COUNTER_PATH === 'string' && window.COUNTER_PATH.length > 0;

function parsePort(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function resolveLanguage(preference) {
  const pref = String(preference || 'auto').trim().toLowerCase();
  if (pref === 'zh' || pref === 'en') return pref;
  return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

const defaultFosuPort = isFosuPreview ? parsePort(window.location.port, 3721) : 3721;
const config = {
  fosuPort: parsePort(params.get('port'), defaultFosuPort),
  language: resolveLanguage(params.get('lang') || 'auto'),
  alwaysShow: params.get('alwaysShow') === '1',
};

const tosuHost =
  params.get('tosuHost') ||
  (!isFosuPreview && window.location.host
    ? window.location.host
    : `127.0.0.1:${parsePort(params.get('tosuPort'), 24050)}`);

const STRINGS = {
  zh: {
    offline: '未连接 fosu（请先启动 start.bat）',
    noMap: '等待在 osu! 中选择谱面...',
    orig: '1.00x 原谱',
    override: (r) => `当前覆写 ${r}x`,
    pitchShift: '变调',
    keepPitch: '保调',
    best: (acc, miss) => `最佳 ${acc.toFixed(2)}%${miss === 0 ? ' FC' : ` (${miss}m)`}`,
    versions: (n) => `${n} 个已存倍速`,
    keys: 'Alt+Left/Right ±0.05 · F6 应用 · F7 还原 · Alt+F7 自动',
    keysOff: '全局热键未启用（可在 fosu 设置开启）',
    lblApply: '应用',
    lblRestore: '还原',
    lblPitch: '音调',
    lblAuto: '自动',
    autoBadge: '自动',
  },
  en: {
    offline: 'fosu offline (start fosu first)',
    noMap: 'Select a beatmap in osu!...',
    orig: '1.00x Original',
    override: (r) => `Override ${r}x`,
    pitchShift: 'Pitch',
    keepPitch: 'Keep Pitch',
    best: (acc, miss) => `Best ${acc.toFixed(2)}%${miss === 0 ? ' FC' : ` (${miss}m)`}`,
    versions: (n) => `${n} saved rate(s)`,
    keys: 'Alt+Left/Right ±0.05 · F6 Apply · F7 Restore · Alt+F7 Auto',
    keysOff: 'Global hotkeys disabled (enable in fosu Settings)',
    lblApply: 'Apply',
    lblRestore: 'Restore',
    lblPitch: 'Pitch',
    lblAuto: 'Auto',
    autoBadge: 'AUTO',
  },
};

function getText() {
  return STRINGS[config.language] || STRINGS.en;
}

function getApiBase() {
  return `http://127.0.0.1:${config.fosuPort}`;
}

function formatHotkeyLegend(bindings) {
  const txt = getText();
  if (!bindings || typeof bindings !== 'object') return txt.keys;
  const parts = [];
  if (bindings.stepDown05 || bindings.stepUp05) {
    parts.push(`${bindings.stepDown05 || '-'}/${bindings.stepUp05 || '-'} ±0.05`);
  }
  if (bindings.apply) parts.push(`${bindings.apply} ${txt.lblApply}`);
  if (bindings.restore) parts.push(`${bindings.restore} ${txt.lblRestore}`);
  if (bindings.toggleAutoRate) parts.push(`${bindings.toggleAutoRate} ${txt.lblAuto}`);
  else if (bindings.togglePitch) parts.push(`${bindings.togglePitch} ${txt.lblPitch}`);
  return parts.length > 0 ? parts.join(' · ') : txt.keys;
}

const elHud = document.getElementById('hud');
const elDot = document.getElementById('dot');
const elRateText = document.getElementById('rateText');
const elPitchBadge = document.getElementById('pitchBadge');
const elAutoBadge = document.getElementById('autoBadge');
const elActiveBadge = document.getElementById('activeBadge');
const elBestBadge = document.getElementById('bestBadge');
const elMapTitle = document.getElementById('mapTitle');
const elMapSub = document.getElementById('mapSub');
const elFootMsg = document.getElementById('footMsg');

let lastSnapshot = null;
let connected = false;
let tosuPlaying = null;
let eventSource = null;
let sseReconnectTimer = null;
let visibilityTimer = null;
let messageTimer = null;

function isPlayingNow() {
  if (typeof tosuPlaying === 'boolean') return tosuPlaying;
  return Boolean(lastSnapshot && lastSnapshot.lastStateNumber === 2);
}

function updateVisibility() {
  if (visibilityTimer) {
    clearTimeout(visibilityTimer);
    visibilityTimer = null;
  }
  const interactionRemaining =
    lastSnapshot && lastSnapshot.lastInteractionAt
      ? 3500 - (Date.now() - lastSnapshot.lastInteractionAt)
      : 0;
  const recentAction = interactionRemaining > 0;
  const playing = isPlayingNow();
  const busy = Boolean(lastSnapshot && lastSnapshot.busy);
  const shouldHide = !config.alwaysShow && playing && !recentAction && !busy;
  elHud.classList.toggle('hidden', shouldHide);

  if (recentAction && !config.alwaysShow && playing && !busy) {
    visibilityTimer = setTimeout(updateVisibility, interactionRemaining + 20);
  }
}

function render() {
  if (messageTimer) {
    clearTimeout(messageTimer);
    messageTimer = null;
  }

  const txt = getText();
  elDot.classList.toggle('offline', !connected);

  if (!connected || !lastSnapshot) {
    elHud.className = 'hud';
    elRateText.textContent = '--';
    elRateText.className = 'rate';
    elPitchBadge.textContent = '';
    elAutoBadge.style.display = 'none';
    elActiveBadge.textContent = 'OFFLINE';
    elActiveBadge.className = 'pill';
    elBestBadge.style.display = 'none';
    elMapTitle.textContent = txt.offline;
    elMapSub.textContent = getApiBase();
    elFootMsg.textContent = txt.keys;
    elFootMsg.className = 'foot-msg keys';
    updateVisibility();
    return;
  }

  const snap = lastSnapshot;
  const bm = snap.beatmap;
  const targetStr = Number(snap.targetRate || 1).toFixed(2);
  const isMatched =
    bm &&
    bm.activeRateKey &&
    Number(bm.activeRate).toFixed(2) === targetStr &&
    Boolean(bm.activeKeepPitch) === Boolean(snap.keepPitch);

  elRateText.textContent = `${targetStr}x`;
  elRateText.className = isMatched ? 'rate matched' : 'rate';

  elPitchBadge.textContent = snap.keepPitch ? txt.keepPitch : txt.pitchShift;
  if (snap.autoRate) {
    elAutoBadge.textContent = txt.autoBadge;
    elAutoBadge.style.display = 'inline-block';
  } else {
    elAutoBadge.style.display = 'none';
  }

  if (bm && bm.activeRateKey) {
    elActiveBadge.textContent = txt.override(Number(bm.activeRate).toFixed(2));
    elActiveBadge.className = 'pill accent';
  } else {
    elActiveBadge.textContent = txt.orig;
    elActiveBadge.className = 'pill';
  }

  const best = bm && (bm.bestTargetScore || bm.bestActiveScore);
  if (best) {
    elBestBadge.textContent = txt.best(best.accuracy, best.countMiss);
    elBestBadge.style.display = 'inline-block';
  } else {
    elBestBadge.style.display = 'none';
  }

  if (bm) {
    elMapTitle.textContent = bm.artist ? `${bm.artist} - ${bm.title}` : bm.title;
    const parts = [];
    if (bm.version) parts.push(`[${bm.version}]`);
    if (bm.versionCount > 0) parts.push(txt.versions(bm.versionCount));
    elMapSub.textContent = parts.join(' · ');
  } else {
    elMapTitle.textContent = txt.noMap;
    elMapSub.textContent = '';
  }

  const msgRemaining = snap.messageAt ? 5000 - (Date.now() - snap.messageAt) : 0;
  const msgFresh = msgRemaining > 0;
  const msgText = config.language === 'zh' ? snap.messageZh : snap.messageEn;
  if (snap.busy || (msgFresh && msgText)) {
    elFootMsg.textContent = msgText || '';
    elFootMsg.className = `foot-msg ${snap.messageType || ''}`;
  } else if (snap.hotkeys && !snap.hotkeys.active) {
    elFootMsg.textContent = txt.keysOff;
    elFootMsg.className = 'foot-msg';
  } else {
    elFootMsg.textContent = formatHotkeyLegend(snap.hotkeys && snap.hotkeys.bindings);
    elFootMsg.className = 'foot-msg keys';
  }

  let stateClass = '';
  if (snap.busy) stateClass = 'state-working';
  else if (msgFresh && snap.messageType === 'err') stateClass = 'state-err';
  else if (msgFresh && snap.messageType === 'ok') stateClass = 'state-ok';
  else if (bm && bm.activeRateKey) stateClass = 'state-override';
  elHud.className = `hud ${stateClass}`;

  if (msgFresh && !snap.busy) {
    messageTimer = setTimeout(render, msgRemaining + 20);
  }

  updateVisibility();
}

function connectFosuStream() {
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (eventSource) {
    try {
      eventSource.close();
    } catch {
      /* ignore close error */
    }
    eventSource = null;
  }

  const es = new EventSource(`${getApiBase()}/api/hud/stream`);
  eventSource = es;

  es.onopen = () => {
    if (eventSource !== es) return;
    connected = true;
    render();
  };

  es.onmessage = (ev) => {
    if (eventSource !== es) return;
    try {
      lastSnapshot = JSON.parse(ev.data);
      connected = true;
      render();
    } catch {
      /* ignore malformed frame */
    }
  };

  es.onerror = () => {
    if (eventSource !== es) return;
    connected = false;
    render();
    try {
      es.close();
    } catch {
      /* ignore close error */
    }
    eventSource = null;
    sseReconnectTimer = setTimeout(connectFosuStream, 2000);
  };
}

// Subscribe only to game state from tosu v2 WebSocket to auto-hide during gameplay
const socket = new WebSocketManager(tosuHost);
socket.api_v2(
  (data) => {
    const stateNum = data && data.state ? data.state.number : null;
    if (typeof stateNum !== 'number') return;
    const nextPlaying = stateNum === 2;
    if (nextPlaying !== tosuPlaying) {
      tosuPlaying = nextPlaying;
      updateVisibility();
    }
  },
  ['state']
);

// Load dashboard settings when running inside tosu
if (hasTosuCounterPath) {
  socket.commands((data) => {
    if (!data || data.command !== 'getSettings' || !data.message) return;
    const msg = data.message;
    let portChanged = false;

    if (msg.fosuPort != null) {
      const nextPort = parsePort(msg.fosuPort, config.fosuPort);
      if (nextPort !== config.fosuPort) {
        config.fosuPort = nextPort;
        portChanged = true;
      }
    }
    if (msg.language != null) {
      config.language = resolveLanguage(msg.language);
    }
    if (typeof msg.alwaysShow === 'boolean') {
      config.alwaysShow = msg.alwaysShow;
    }

    render();
    if (portChanged) {
      connectFosuStream();
    }
  });
  socket.sendCommand('getSettings', encodeURI(window.COUNTER_PATH));
}

connectFosuStream();
render();
