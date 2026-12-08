import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileHotkeyBindings,
  DEFAULT_HOTKEY_BINDINGS,
  HOTKEY_PRESETS,
  normalizeHotkeyBindings,
} from './hotkeyDefs.js';
import { logInfo, logWarn } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, 'win-hotkeys.ps1');

let child = null;
let status = {
  enabled: false,
  active: false,
  bindings: { ...DEFAULT_HOTKEY_BINDINGS },
  registered: [],
  failed: [],
  error: null,
};

export function getHotkeyStatus() {
  return {
    ...status,
    bindings: { ...status.bindings },
    presets: HOTKEY_PRESETS,
  };
}

/**
 * Start the Windows RegisterHotKey helper process with the given bindings map.
 * No-op on non-Windows platforms.
 */
export function startGlobalHotkeys(bindings, onHotkey, onStatusChange) {
  stopGlobalHotkeys(bindings);

  const { normalized, compiled } = compileHotkeyBindings(bindings);

  if (process.platform !== 'win32') {
    status = {
      enabled: false,
      active: false,
      bindings: normalized,
      registered: [],
      failed: [],
      error: 'Global hotkeys are only supported on Windows',
    };
    onStatusChange?.(getHotkeyStatus());
    return;
  }

  if (compiled.length === 0) {
    status = {
      enabled: true,
      active: false,
      bindings: normalized,
      registered: [],
      failed: [],
      error: 'No global hotkeys bound',
    };
    onStatusChange?.(getHotkeyStatus());
    return;
  }

  status = {
    enabled: true,
    active: false,
    bindings: normalized,
    registered: [],
    failed: [],
    error: null,
  };
  onStatusChange?.(getHotkeyStatus());

  const b64 = Buffer.from(JSON.stringify(compiled), 'utf8').toString('base64');

  const proc = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-File', SCRIPT_PATH,
      '-ParentPid', String(process.pid),
      '-BindingsB64', b64,
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  child = proc;

  let stdoutBuf = '';
  let stderrBuf = '';

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'ready') {
          status = {
            enabled: true,
            active: (msg.registered || []).length > 0,
            bindings: normalized,
            registered: msg.registered || [],
            failed: msg.failed || [],
            error: (msg.registered || []).length === 0 ? 'Failed to register hotkeys (conflict with another app)' : null,
          };
          if (status.error || status.failed.length > 0) {
            logWarn('hotkeys', 'ready_partial_or_failed', {
              registered: status.registered,
              failed: status.failed,
              error: status.error,
            });
          } else {
            logInfo('hotkeys', 'ready', { registered: status.registered });
          }
          onStatusChange?.(getHotkeyStatus());
        } else if (msg.type === 'hotkey') {
          logInfo('hotkeys', 'triggered', { action: msg.action, delta: msg.delta });
          onHotkey?.(msg);
        }
      } catch {
        // ignore non-JSON output
      }
    }
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
  });

  proc.on('exit', (code) => {
    if (child !== proc) return;
    child = null;
    status = {
      ...status,
      active: false,
      error: status.enabled ? (stderrBuf.trim() || `Hotkey helper exited (${code})`) : null,
    };
    if (status.error) {
      logWarn('hotkeys', 'helper_exited', { code, error: status.error });
    }
    onStatusChange?.(getHotkeyStatus());
  });

  proc.on('error', (err) => {
    if (child !== proc) return;
    child = null;
    status = {
      enabled: true,
      active: false,
      bindings: normalized,
      registered: [],
      failed: [],
      error: err.message,
    };
    logWarn('hotkeys', 'helper_error', { error: err });
    onStatusChange?.(getHotkeyStatus());
  });
}

export function stopGlobalHotkeys(bindings) {
  const prev = child;
  child = null;
  status = {
    enabled: false,
    active: false,
    bindings: normalizeHotkeyBindings(bindings || status.bindings),
    registered: [],
    failed: [],
    error: null,
  };
  if (prev && !prev.killed) {
    try {
      prev.kill();
    } catch {
      // ignore
    }
  }
}
