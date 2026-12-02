'use strict';

const os = require('os');
const path = require('path');

const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);

/** BASE_PATH "/s/abc/" -> "/s/abc", "" or "/" -> "" (only letters, digits, - _ . / allowed) */
function basePath(v) {
  const p = String(v || '').trim().replace(/\/+$/, '');
  if (!p) return '';
  if (!/^(\/[A-Za-z0-9._-]+)+$/.test(p)) throw new Error(`Invalid BASE_PATH: ${v}`);
  return p;
}

// Standard: Repository-Layout  <repo>/webconsole/backend  ->  <repo>/sim
const repoSimDir = path.resolve(__dirname, '..', '..', '..', 'sim');

module.exports = Object.freeze({
  httpPort: int(process.env.PORT, 3000),
  // Path prefix under which a reverse proxy serves the web console, e.g. /s/abc123 (the platform
  // mclabsim-platform runs one container per session). Everything – page, /api, WebSockets
  // (<base>/ws/uart, <base>/ws/control) and the IDE (<base>/ide/) – is then under this prefix.
  // Empty = at the root as before. docs/PLATFORM.md
  basePath: basePath(process.env.BASE_PATH),
  // Pause the simulation when no browser has been connected for this many seconds and continue it
  // when a browser connects again (saves CPU on a shared server). 0 = off (default).
  autoPauseSeconds: int(process.env.AUTO_PAUSE_SECONDS, 0),
  // Own ports of the WebSockets (0 = only through the HTTP port under <base>/ws/uart, <base>/ws/control)
  uartWsPort: int(process.env.UART_WS_PORT, 3333),
  controlWsPort: int(process.env.CONTROL_WS_PORT, 3334),

  // Renode-interne Ports (nur im Container bzw. auf localhost, nicht exponiert)
  renodeHost: process.env.RENODE_HOST || '127.0.0.1',
  renodeMonitorPort: int(process.env.RENODE_MONITOR_PORT, 1234),
  renodeQueryPort: int(process.env.RENODE_QUERY_PORT, 1235), // TivaSysCtl.ServeQueries ($queryPort im .resc)
  renodeUartPort: int(process.env.RENODE_UART_PORT, 3335), // UartHostTerminal.ServeTcp im .resc
  // GDB server of the simulation (machine StartGdbServer), exposed to the host; 0 = off.
  // Always active while the backend runs (idle machine without firmware); the first GDB
  // connection starts the simulation (autostartEmulation).
  renodeGdbPort: int(process.env.RENODE_GDB_PORT, 3030),

  renodeBin: process.env.RENODE_BIN || 'renode',
  renodeHeadlessFlag: process.env.RENODE_HEADLESS_FLAG || '--disable-gui',
  renodeStartTimeoutMs: int(process.env.RENODE_START_TIMEOUT_MS, 60000),
  // Renode einmal starten und für jeden Versuch nur die Maschine neu laden (RENODE_PERSISTENT=0: wie
  // früher je Versuch ein neuer Renode-Prozess)
  renodePersistent: process.env.RENODE_PERSISTENT !== '0',

  // Simulator-Verzeichnis aus dem Repository (models/, platforms/, tm4c1294.resc, experiments/).
  // Renode wird mit diesem Arbeitsverzeichnis gestartet, damit die relativen Pfade der .resc stimmen.
  simDir: process.env.SIM_DIR || repoSimDir,
  // TI-Headerdatei für die Registernamen der Simulations-Anzeige
  headerPath: process.env.HEADER_PATH || path.resolve(__dirname, '..', '..', '..', 'common', 'tm4c1294ncpdt.h'),
  experimentsSubdir: process.env.EXPERIMENTS_SUBDIR || 'experiments',
  // Hierhin schreibt das Backend die aus <id>.json erzeugte Plattform (.repl) und das Startskript (.resc)
  generatedDir: process.env.GENERATED_DIR || path.join(os.tmpdir(), 'renode4mc-experiments'),

  elfPath: process.env.ELF_PATH || '/tmp/app.elf',
  publicDir: process.env.PUBLIC_DIR || path.join(__dirname, '..', 'public'),
  maxUploadBytes: int(process.env.MAX_UPLOAD_BYTES, 16 * 1024 * 1024),

  pollIntervalMs: int(process.env.POLL_INTERVAL_MS, 100),

  // ---- IDE (OpenVSCode Server, docs/IDE.md) ----
  // Program of OpenVSCode Server; not found = no IDE (the "IDE" view then explains how to get it)
  ideBin: process.env.IDE_BIN || 'openvscode-server',
  // Internal port of the IDE; it is only reachable through this backend under /ide/
  idePort: int(process.env.IDE_PORT, 3100),
  // Projects of the students (Docker: volume renode4mc-data) and the IDE's settings/state
  workspaceDir: process.env.WORKSPACE_DIR || path.join(os.homedir(), 'renode4mc-workspace'),
  ideDataDir: process.env.IDE_DATA_DIR || path.join(os.homedir(), '.renode4mc', 'vscode'),
  // Extensions (Cortex-Debug, clangd, helper) – in the image, not in the volume; empty = default
  ideExtensionsDir: process.env.IDE_EXTENSIONS_DIR || '',
  // Repository root as seen by the projects (tools/tm4c.mk, tools/r4mc.mjs, common/)
  r4mcRoot: process.env.R4MC_ROOT || path.resolve(__dirname, '..', '..', '..'),
  // TI register description for the debugger (peripheral view); missing = no peripheral view
  svdPath: process.env.SVD_PATH || path.resolve(__dirname, '..', '..', '..', 'svd', 'TM4C1294NCPDT.svd'),
  // Project template and helper extension (webconsole/ide)
  ideAssetsDir: process.env.IDE_ASSETS_DIR || path.resolve(__dirname, '..', '..', 'ide'),
  // History service (webconsole/history): snapshots of the projects in a separate container;
  // empty = no history (the IDE says so)
  historyUrl: process.env.HISTORY_URL || '',
  ideGdb: process.env.IDE_GDB || 'gdb-multiarch',
  ideClangd: process.env.IDE_CLANGD || 'clangd',
});
