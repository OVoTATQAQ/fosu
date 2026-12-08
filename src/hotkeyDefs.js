/**
 * Canonical hotkey definitions, presets, and Win32 virtual-key parser.
 * Zero external dependencies.
 */

export const MOD_ALT = 0x0001;
export const MOD_CONTROL = 0x0002;
export const MOD_SHIFT = 0x0004;
export const MOD_WIN = 0x0008;
export const MOD_NOREPEAT = 0x4000;

export const HOTKEY_ACTIONS = [
  { id: 'stepDown05', action: 'step', delta: -0.05, repeat: true },
  { id: 'stepUp05', action: 'step', delta: 0.05, repeat: true },
  { id: 'stepDown01', action: 'step', delta: -0.01, repeat: true },
  { id: 'stepUp01', action: 'step', delta: 0.01, repeat: true },
  { id: 'apply', action: 'apply', delta: 0, repeat: false },
  { id: 'restore', action: 'restore', delta: 0, repeat: false },
  { id: 'togglePitch', action: 'togglePitch', delta: 0, repeat: false },
  { id: 'toggleAutoRate', action: 'toggleAutoRate', delta: 0, repeat: false },
];

export const HOTKEY_PRESETS = {
  // Non-typing keys that never trigger osu!stable's beatmap search box or Autoplay
  arrows: {
    stepDown05: 'Alt+Left',
    stepUp05: 'Alt+Right',
    stepDown01: 'Alt+Down',
    stepUp01: 'Alt+Up',
    apply: 'F6',
    restore: 'F7',
    togglePitch: 'Alt+F6',
    toggleAutoRate: 'Alt+F7',
  },
  numpad: {
    stepDown05: 'Alt+Num-',
    stepUp05: 'Alt+Num+',
    stepDown01: 'Alt+Num/',
    stepUp01: 'Alt+Num*',
    apply: 'Alt+Num0',
    restore: 'Alt+Num.',
    togglePitch: 'Alt+Num9',
    toggleAutoRate: 'Alt+Num8',
  },
  classic: {
    stepDown05: 'Ctrl+Alt+-',
    stepUp05: 'Ctrl+Alt+=',
    stepDown01: 'Ctrl+Alt+[',
    stepUp01: 'Ctrl+Alt+]',
    apply: 'Ctrl+Alt+Enter',
    restore: 'Ctrl+Alt+R',
    togglePitch: 'Ctrl+Alt+P',
    toggleAutoRate: 'Ctrl+Alt+A',
  },
};

export const DEFAULT_HOTKEY_BINDINGS = { ...HOTKEY_PRESETS.arrows };

const KEY_TO_VK = {
  F1: 0x70, F2: 0x71, F3: 0x72, F4: 0x73, F5: 0x74, F6: 0x75,
  F7: 0x76, F8: 0x77, F9: 0x78, F10: 0x79, F11: 0x7a, F12: 0x7b,
  LEFT: 0x25, UP: 0x26, RIGHT: 0x27, DOWN: 0x28,
  INSERT: 0x2d, DELETE: 0x2e, HOME: 0x24, END: 0x23, PAGEUP: 0x21, PAGEDOWN: 0x22,
  ENTER: 0x0d, BACKSPACE: 0x08, TAB: 0x09, SPACE: 0x20, PAUSE: 0x13,
  NUM0: 0x60, NUM1: 0x61, NUM2: 0x62, NUM3: 0x63, NUM4: 0x64,
  NUM5: 0x65, NUM6: 0x66, NUM7: 0x67, NUM8: 0x68, NUM9: 0x69,
  'NUM*': 0x6a, 'NUM+': 0x6b, 'NUM-': 0x6d, 'NUM.': 0x6e, 'NUM/': 0x6f,
  '-': 0xbd, '=': 0xbb, '[': 0xdb, ']': 0xdd,
  ';': 0xba, "'": 0xde, ',': 0xbc, '.': 0xbe, '/': 0xbf, '\\': 0xdc, '`': 0xc0,
};

for (let i = 0; i <= 9; i++) {
  KEY_TO_VK[String(i)] = 0x30 + i;
}
for (let c = 65; c <= 90; c++) {
  KEY_TO_VK[String.fromCharCode(c)] = c;
}

const CANONICAL_KEY_LABEL = {
  LEFT: 'Left', UP: 'Up', RIGHT: 'Right', DOWN: 'Down',
  INSERT: 'Insert', DELETE: 'Delete', HOME: 'Home', END: 'End',
  PAGEUP: 'PageUp', PAGEDOWN: 'PageDown',
  ENTER: 'Enter', BACKSPACE: 'Backspace', TAB: 'Tab', SPACE: 'Space', PAUSE: 'Pause',
  NUM0: 'Num0', NUM1: 'Num1', NUM2: 'Num2', NUM3: 'Num3', NUM4: 'Num4',
  NUM5: 'Num5', NUM6: 'Num6', NUM7: 'Num7', NUM8: 'Num8', NUM9: 'Num9',
  'NUM*': 'Num*', 'NUM+': 'Num+', 'NUM-': 'Num-', 'NUM.': 'Num.', 'NUM/': 'Num/',
};

/**
 * Parse a shortcut string like "Alt+Left", "F6", "Alt+Num+", "Ctrl+Alt+-" into Win32 RegisterHotKey data.
 * Returns null if empty or invalid.
 */
export function parseHotkeyString(raw, allowRepeat = false) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Split by '+' while preserving trailing '+' or 'Num+' key tokens
  const parts = [];
  let buf = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '+') {
      if (buf === '' || buf.toUpperCase() === 'NUM') {
        buf += '+';
      } else {
        parts.push(buf.trim());
        buf = '';
      }
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(buf.trim());
  if (parts.length === 0) return null;

  const keyRaw = parts.pop();
  const keyUpper = keyRaw.toUpperCase();
  const vk = KEY_TO_VK[keyUpper];
  if (!vk) return null;

  let modifiers = 0;
  const modLabels = [];
  const seenMods = new Set();
  for (const m of parts) {
    const u = m.toUpperCase();
    if ((u === 'CTRL' || u === 'CONTROL') && !seenMods.has('CTRL')) {
      modifiers |= MOD_CONTROL;
      seenMods.add('CTRL');
    } else if (u === 'ALT' && !seenMods.has('ALT')) {
      modifiers |= MOD_ALT;
      seenMods.add('ALT');
    } else if (u === 'SHIFT' && !seenMods.has('SHIFT')) {
      modifiers |= MOD_SHIFT;
      seenMods.add('SHIFT');
    } else if ((u === 'WIN' || u === 'META') && !seenMods.has('WIN')) {
      modifiers |= MOD_WIN;
      seenMods.add('WIN');
    } else {
      return null;
    }
  }

  if (seenMods.has('CTRL')) modLabels.push('Ctrl');
  if (seenMods.has('Alt') || seenMods.has('ALT')) modLabels.push('Alt');
  if (seenMods.has('SHIFT')) modLabels.push('Shift');
  if (seenMods.has('WIN')) modLabels.push('Win');

  const keyLabel = CANONICAL_KEY_LABEL[keyUpper] || keyUpper;
  const label = modLabels.length > 0 ? `${modLabels.join('+')}+${keyLabel}` : keyLabel;
  if (!allowRepeat) modifiers |= MOD_NOREPEAT;

  return { modifiers, vk, label };
}

/**
 * Normalize a user bindings object against HOTKEY_ACTIONS.
 * Missing keys fall back to DEFAULT_HOTKEY_BINDINGS; explicit "" stays unbound.
 */
export function normalizeHotkeyBindings(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const def of HOTKEY_ACTIONS) {
    if (Object.prototype.hasOwnProperty.call(src, def.id)) {
      const val = String(src[def.id] ?? '').trim();
      if (!val) {
        out[def.id] = '';
      } else {
        const parsed = parseHotkeyString(val, def.repeat);
        out[def.id] = parsed ? parsed.label : DEFAULT_HOTKEY_BINDINGS[def.id];
      }
    } else {
      out[def.id] = DEFAULT_HOTKEY_BINDINGS[def.id];
    }
  }
  return out;
}

/**
 * Compile normalized bindings into Win32 registration records for win-hotkeys.ps1.
 */
export function compileHotkeyBindings(bindings) {
  const normalized = normalizeHotkeyBindings(bindings);
  const compiled = [];
  let nextId = 1;
  for (const def of HOTKEY_ACTIONS) {
    const str = normalized[def.id];
    if (!str) continue;
    const parsed = parseHotkeyString(str, def.repeat);
    if (!parsed) continue;
    compiled.push({
      id: nextId++,
      actionId: def.id,
      action: def.action,
      delta: def.delta,
      label: parsed.label,
      modifiers: parsed.modifiers,
      vk: parsed.vk,
    });
  }
  return { normalized, compiled };
}
