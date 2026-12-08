'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');

const cfg = require('./lib/config');
const experiments = require('./lib/experiments');
const { RenodeManager, assertPortsFree } = require('./lib/renodeManager');
const { UartBridge } = require('./lib/uartBridge');
const { ControlBridge } = require('./lib/controlBridge');
const { Ide } = require('./lib/ide');
const { History } = require('./lib/history');
const { spawn } = require('child_process');

// ---------------------------------------------------------------------------
// Laufzeit-Komponenten
// ---------------------------------------------------------------------------

// Idle-Maschine (GDB-Server ohne Versuch): Basis-Plattform + PC-Terminal an jedem UART0..7
// (uartN serviert in der Idle-Maschine den TCP-Port RENODE_UART_PORT + N), damit das UART-Monitor
// der Webkonsole die Ein-/Ausgabe einer per GDB "load" geladenen Firmware auf dem UART des
// gewählten Versuchs anzeigt
fs.mkdirSync(cfg.generatedDir, { recursive: true });
const firmwareNamePath = path.join(cfg.generatedDir, 'firmware-name.json');
const idleReplPath = path.join(cfg.generatedDir, 'idle.repl');
fs.writeFileSync(
  idleReplPath,
  [
    '// Idle machine for the GDB server (RENODE_GDB_PORT): base platform + host terminal on every UART.',
    ...Array.from({ length: 8 }, (_, n) => [`host${n}: UART.UartHostTerminal @ uart${n}`, '    baudRate: 115200', '    format: "8N1"', '']).flat(),
  ].join('\n'),
);

const renode = new RenodeManager({
  bin: cfg.renodeBin,
  headlessFlag: cfg.renodeHeadlessFlag,
  monitorPort: cfg.renodeMonitorPort,
  queryPort: cfg.renodeQueryPort,
  gdbPort: cfg.renodeGdbPort,
  uartPort: cfg.renodeUartPort,
  idleReplPath,
  cwd: cfg.simDir,
  persistent: cfg.renodePersistent,
  host: cfg.renodeHost,
});

const uart = new UartBridge({
  wsPort: cfg.uartWsPort,
  renodeHost: cfg.renodeHost,
  renodePort: cfg.renodeUartPort,
});

const ide = new Ide(cfg);
const history = new History({ url: cfg.historyUrl, workspaceDir: cfg.workspaceDir });

const control = new ControlBridge({
  headerPath: cfg.headerPath,
  wsPort: cfg.controlWsPort,
  renodeHost: cfg.renodeHost,
  monitorPort: cfg.renodeMonitorPort,
  queryPort: cfg.renodeQueryPort,
  pollIntervalMs: cfg.pollIntervalMs,
});

// Gemerkter Firmware-Dateiname (GDB-"load") aus dem letzten Lauf wiederherstellen
try {
  control.gdbFirmwareName = JSON.parse(fs.readFileSync(firmwareNamePath, 'utf8')).name || null;
} catch { /* nur Anzeige – optional */ }

let activeExperiment = null;
let activeIsSolution = false; // läuft gerade die Musterlösung?
let previewExp = null; // in der Vorschau gewählter Versuch (UART-Ziel der Idle-Maschine)
control.previewExperiment = () => previewExp; // idle machine: UART devices of the preview experiment

// Pseudo-Versuch für die Idle-Maschine: damit das Control-WebSocket die Simulations-Anzeige
// bedienen kann, während kein Versuch läuft (die Idle-Simulation wird von einer GDB-Verbindung
// auf RENODE_GDB_PORT per autostart gestartet)
const IDLE_EXPERIMENT = {
  id: 'idle',
  title: 'Idle simulation (GDB server)',
  machine: 'tm4c1294',
  elements: [],
  leds: [],
  buttons: [],
  signals: [],
  reset: { path: 'sysbus.sysctl' },
  status: { path: 'sysbus.sysctl' },
  debug: { cpu: 'sysbus.cpu' },
};

/**
 * Channels of the UART bridge for an experiment: one per UART device, TCP port = RENODE_UART_PORT +
 * UART number (the generated .resc and the idle machine use the same ports, docs/UART_DATAFLOW.md).
 */
function uartChannels(exp) {
  return ((exp && exp.uarts) || []).map((d) => ({ id: d.id, port: cfg.renodeUartPort + d.uart }));
}

/** Variables of the generated .resc: setting and TCP port of every UART device */
function uartRescVars(exp) {
  const settings = control.terminalSettings(exp) || {};
  return ((exp && exp.uarts) || []).flatMap((d) => {
    const st = settings[d.id] || d;
    return [
      [`uart${d.uart}Baud`, String(st.baud)],
      [`uart${d.uart}Format`, `"${st.format}"`],
      [`uart${d.uart}Port`, String(cfg.renodeUartPort + d.uart)],
    ];
  });
}

/** Idle machine: connect the UART bridge to the devices of the experiment selected in the preview
 *  (in the idle machine every UART n has a device hostN on RENODE_UART_PORT + N). */
async function reattachIdleUart() {
  if (activeExperiment || cfg.renodeGdbPort <= 0 || !renode.running) return;
  const channels = uartChannels(previewExp);
  const wanted = channels.length ? channels : [{ id: 'PC', port: cfg.renodeUartPort }];
  // already connected to exactly these devices: only their setting may differ (other experiment)
  if (uart.isAttachedTo(wanted)) {
    await control.applyIdleUartSettings().catch(() => {});
    return;
  }
  try {
    uart.detach('idle-uart-switch');
    await uart.attach(wanted, Math.min(cfg.renodeStartTimeoutMs, 8000), () => renode.running);
    await control.applyIdleUartSettings();
  } catch (e) {
    console.error(`[server] switching the idle UART bridge failed: ${e.message}`);
  }
}

/** Idle-Maschine an den Vorschau-Versuch anpassen: LEDs (GPIO-Pins), Taster, Signale –
 *  damit Board/Oszi in der per GDB gestarteten Simulation bedienbar/anzeigbar sind. */
function syncIdleExperiment() {
  const idle = control.experiment;
  if (activeExperiment || !control.attached || !idle || idle.id !== 'idle') return;
  const p = previewExp;
  idle.leds = p?.leds || [];
  idle.buttons = p?.buttons || [];
  idle.signals = p?.signals || [];
  idle.sensor = p?.sensor || null;
  idle.analogs = p?.analogs || []; // the idle machine has adc0 as well (same platform)
  idle.keypad = p?.keypad || null;
  control.ledStates = Object.fromEntries(idle.leds.map((l) => [l.id, false]));
  control._broadcast(control._hello());
}

async function attachIdleControl() {
  if (activeExperiment || cfg.renodeGdbPort <= 0 || !renode.running) return;
  await reattachIdleUart();
  try {
    await control.attach(IDLE_EXPERIMENT, cfg.renodeStartTimeoutMs, () => renode.running);
    await control.applyIdleUartSettings();
    syncIdleExperiment();
  } catch (e) {
    console.error(`[server] attaching the idle control failed: ${e.message}`);
  }
}

// Warnungen/Fehler der Modelle (z. B. Fehlkonfiguration von Registern) an den Browser
renode.on('log', (line) => control.diagnostic(line));

renode.on('log', (line) => control.onRenodeLog(line));

renode.on('exit', () => {
  activeExperiment = null;
  uart.detach('renode-exit');
  control.detach();
});

// Serialisiert Start-Vorgänge (gleichzeitige Uploads)
let chain = Promise.resolve();
function exclusive(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

async function startExperiment(exp) {
  uart.detach('renode-restart');
  control.detach();
  activeExperiment = null;

  await renode.stop({ restoreIdle: false }); // the new experiment clears the machine anyway
  renode.logTail = []; // kein Log des vorherigen Laufs in der Fehlermeldung
  control.resetDiagnostics();
  const ports = [
    // Dauerbetrieb: der Monitor-Port gehört dem laufenden Renode
    ...(cfg.renodePersistent ? [] : [{ port: cfg.renodeMonitorPort, name: 'Renode-Monitor' }]),
    { port: cfg.renodeQueryPort, name: 'Renode query port' },
    ...uartChannels(exp).map((c) => ({ port: c.port, name: `UART device "${c.id}"` })),
  ];
  if (cfg.renodeGdbPort > 0) ports.push({ port: cfg.renodeGdbPort, name: 'Renode GDB server (RENODE_GDB_PORT)' });
  if (exp.ledBridge) ports.push({ port: Number(new URL(exp.ledBridge).port), name: 'LED-Bridge' });
  await assertPortsFree(ports);

  control.resetLog();
  const rescPath = experiments.prepare(exp, cfg.generatedDir);
  await renode.start(exp.id, rescPath, cfg.elfPath, uartRescVars(exp), exp.machine);
  const alive = () => renode.running;
  // Reihenfolge: UART-Socket existiert erst, wenn das .resc-Skript die Maschine angelegt hat
  await uart.attach(uartChannels(exp), cfg.renodeStartTimeoutMs, alive);
  await control.attach(exp, cfg.renodeStartTimeoutMs, alive);
  activeExperiment = exp;
  rearmAutoPause(); // e.g. started through the API while no browser is connected
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
// All routes live on "app"; "root" mounts it under BASE_PATH (empty = at the root as before)
const BASE = cfg.basePath;
const app = express.Router();
const root = express();
root.disable('x-powered-by');
// "<base>" -> "<base>/" (the page's relative paths need the slash)
if (BASE) {
  root.use((req, res, next) => {
    if (req.path !== BASE) return next();
    const q = req.url.indexOf('?');
    res.redirect(301, `${BASE}/${q >= 0 ? req.url.slice(q) : ''}`);
  });
}
root.use(BASE || '/', app);

const upload = multer({
  storage: multer.diskStorage({
    destination: path.dirname(cfg.elfPath),
    filename: (_req, _file, cb) => cb(null, `${path.basename(cfg.elfPath)}.${Date.now()}.upload`),
  }),
  limits: { fileSize: cfg.maxUploadBytes, files: 1 },
  fileFilter: (_req, file, cb) => {
    // CCS/tiarmclang erzeugt .out, GCC meist .elf – beides ist ELF
    if (!/\.(elf|out|axf)$/i.test(file.originalname)) return cb(new Error('Only .out/.elf files are allowed'));
    cb(null, true);
  },
});

function isElf(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const magic = Buffer.alloc(4);
    fs.readSync(fd, magic, 0, 4, 0);
    return magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  } finally {
    fs.closeSync(fd);
  }
}

/** GET /api/health – for the platform and Docker: backend up, Renode ready, IDE ready */
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    version: process.env.GIT_VERSION || null,
    basePath: BASE,
    renode: { running: renode.running, booting: !!renode.booting },
    ide: { available: ide.available, ready: !!ide.ready },
    browsers: control.clientCount,
    autoPaused,
  });
});

app.get('/api/experiments', (_req, res) => {
  res.json(experiments.list(cfg.simDir, cfg.experimentsSubdir));
});

/**
 * GET /api/experiments/:id – Konfiguration eines Versuchs OHNE Start (Vorschau der Bedienelemente,
 * solange keine Firmware geladen ist) und die gemerkte Terminal-Einstellung.
 */
app.get('/api/experiments/:id', (req, res) => {
  let exp;
  try {
    exp = experiments.load(cfg.simDir, cfg.experimentsSubdir, req.params.id);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
  if (!exp) return res.status(404).json({ error: `Unknown experiment: ${req.params.id}` });
  previewExp = exp;
  // Läuft die Idle-Maschine: UART-Brücke auf den Terminal-UART dieses Versuchs umschalten
  // und dessen Elemente (LEDs/Taster/Signale) in die Idle-Maschine übernehmen
  exclusive(() => {
    reattachIdleUart();
    syncIdleExperiment();
  }).catch(() => {});
  res.json({ experiment: experiments.publicView(exp), terminal: control.terminalSettings(exp) });
});

/** POST /api/firmware-name { name } – Dateiname der gewählten Firmware merken (nur Anzeige,
 *  z. B. in der Idle-Maschine, wenn die Firmware per GDB "load" geladen wird) */
app.post('/api/firmware-name', express.json({ limit: '1kb' }), (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 200);
  if (!name) return res.status(400).json({ error: 'name missing' });
  control.gdbFirmwareName = name;
  try {
    fs.writeFileSync(firmwareNamePath, JSON.stringify({ name })); // überlebt Backend-Neustarts
  } catch { /* Anzeige nur – Persistenz optional */ }
  res.json({ name });
});

/** POST /api/terminal { experiment_id, id?, baud, format } – setting of UART device "id" (default:
 *  the first device) before the start */
app.post('/api/terminal', express.json({ limit: '1kb' }), (req, res) => {
  const { experiment_id: expId, id, baud, format } = req.body || {};
  if (!experiments.isValidId(expId)) return res.status(400).json({ error: 'Invalid experiment ID' });
  try {
    const exp = experiments.load(cfg.simDir, cfg.experimentsSubdir, expId);
    const dev = exp && (exp.uarts || []).find((d) => (id === undefined ? true : d.id === id));
    if (!dev) return res.status(400).json({ error: id === undefined ? 'This experiment has no UART device' : `Unknown UART device: ${id}` });
    res.json(control.rememberTerminalSettings(expId, dev.id, Number(baud), String(format || '').toUpperCase()));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

let gdbStateCache = { at: 0, value: null }; // /api/status wird gepollt – Monitor-Abfrage drosseln

app.get('/api/status', async (req, res) => {
  // ?experiment=<id>: aktuell in der Vorschau gewählter Versuch – die Idle-Maschine übernimmt
  // dessen Terminal-UART und Elemente (auch ohne dass /api/experiments/:id lief)
  const sel = typeof req.query.experiment === 'string' ? req.query.experiment : null;
  if (sel && sel !== previewExp?.id && experiments.isValidId(sel)) {
    try {
      const exp = experiments.load(cfg.simDir, cfg.experimentsSubdir, sel);
      if (exp) {
        previewExp = exp;
        if (!activeExperiment && renode.running && cfg.renodeGdbPort > 0) {
          reattachIdleUart().catch(() => {});
          syncIdleExperiment();
        }
      }
    } catch { /* unbekannte id – ignorieren */ }
  }
  // Live GDB state (null when RENODE_GDB_PORT=0): listening = port bound, connected = a GDB
  // client is attached right now, emulationStarted = the simulation runs (in the idle state this
  // becomes true when the first GDB connection starts the simulation via autostart)
  let gdb = null;
  if (cfg.renodeGdbPort > 0) {
    if (gdbStateCache.value && Date.now() - gdbStateCache.at < 1500) {
      gdb = { port: cfg.renodeGdbPort, ...gdbStateCache.value };
    } else {
      // Über die persistente Monitor-Verbindung der Control-Bridge, wenn die hängt – sonst
      // kollidiert die transiente Verbindung mit ihr (Renode-Monitor: eine Verbindung, Backlog 1).
      // Bounded: /api/status wird vom Frontend gepollt und muss immer antworten – bei Timeout
      // wird der zuletzt gecachte Stand geliefert.
      const v = await Promise.race([
        (control.attached ? control.gdbState(cfg.renodeGdbPort) : renode.gdbState()).catch(() => ({})),
        new Promise((r) => setTimeout(() => r(null), 2500)),
      ]);
      if (v) {
        gdbStateCache = { at: Date.now(), value: v };
        gdb = { port: cfg.renodeGdbPort, ...v };
      } else {
        gdb = { port: cfg.renodeGdbPort, ...(gdbStateCache.value || { listening: renode.gdbListening }) };
      }
    }
  }
  res.json({
    running: renode.running && !!activeExperiment,
    experiment: activeExperiment ? experiments.publicView(activeExperiment) : null,
    solution: !!activeExperiment && activeIsSolution,
    gdb,
  });
});

/**
 * Start experiment exp with the uploaded ELF (tmp = path of the upload). Answers the request itself.
 */
async function runUploadedFirmware(res, exp, tmp, originalName) {
  const cleanup = () => tmp && fs.rm(tmp, { force: true }, () => {});
  if (!isElf(tmp)) {
    cleanup();
    return res.status(400).json({ error: 'The file is not a valid ELF binary' });
  }
  try {
    await exclusive(async () => {
      // Browser zuerst sauber trennen (Code 4000 -> sofortiger Reconnect), dann Renode beenden
      uart.detach('renode-restart');
      control.detach();
      await renode.stop({ restoreIdle: false });
      const data = fs.readFileSync(tmp);
      control.firmware = {
        name: path.basename(originalName),
        size: data.length,
        sha256: crypto.createHash('sha256').update(data).digest('hex').slice(0, 16),
        loadedAt: Date.now(),
      };
      fs.renameSync(tmp, cfg.elfPath);
      await startExperiment(exp);
      activeIsSolution = false;
    });
    console.log(`[server] experiment "${exp.id}" is running (${path.basename(originalName)})`);
    res.status(200).json({ status: 'running', experiment: experiments.publicView(exp) });
  } catch (e) {
    cleanup();
    console.error(`[server] start failed: ${e.message}`);
    const log = renode.logTail.slice(-30);
    await renode.stop().catch(() => {});
    await attachIdleControl();
    res.status(500).json({ error: e.message, log });
  }
}

/** multipart upload (field "file", optional "experiment_id"); defaultExp() = experiment without id */
function firmwareUpload(defaultExp) {
  return (req, res) => {
    upload.single('file')(req, res, async (err) => {
      const tmp = req.file && req.file.path;
      const cleanup = () => tmp && fs.rm(tmp, { force: true }, () => {});
      if (err) {
        cleanup();
        return res.status(400).json({ error: err.message });
      }
      if (!req.file) return res.status(400).json({ error: 'No file received (field "file")' });

      const id = (req.body && req.body.experiment_id) || defaultExp()?.id;
      if (!id) {
        cleanup();
        return res.status(400).json({ error: 'No experiment selected – choose one in the web console first' });
      }
      let exp;
      try {
        exp = experiments.load(cfg.simDir, cfg.experimentsSubdir, id);
      } catch (e) {
        cleanup();
        return res.status(500).json({ error: e.message });
      }
      if (!exp) {
        cleanup();
        return res.status(400).json({ error: `Unknown experiment: ${id}` });
      }
      await runUploadedFirmware(res, exp, tmp, req.file.originalname);
    });
  };
}

app.post('/upload', firmwareUpload(() => null));

/**
 * POST /api/firmware (multipart: file, experiment_id optional) – like /upload, but without
 * experiment_id the experiment selected in the web console is started (used by "r4mc load" / make load
 * and the IDE). Example:  curl -F file=@main.elf http://localhost:3000/api/firmware
 */
app.post('/api/firmware', firmwareUpload(() => previewExp || activeExperiment));

// ---------------------------------------------------------------------------
// IDE (docs/IDE.md)
// ---------------------------------------------------------------------------
app.get('/api/ide/status', (_req, res) => {
  res.json({
    available: ide.available,
    running: !!ide.proc,
    url: `${BASE}/ide/`,
    workspace: cfg.workspaceDir,
    projects: ide.available ? ide.projects() : [],
    svd: ide.svdAvailable,
    gdbPort: cfg.renodeGdbPort,
    history: history.enabled,
  });
});

app.post('/api/ide/projects', express.json({ limit: '1kb' }), (req, res) => {
  try {
    res.json(ide.createProject(String(req.body?.name || '').trim()));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/api/ide/zip', (_req, res) => {
  ide.zip(res, null).catch(() => {});
});

app.get('/api/ide/projects/:name/zip', (req, res) => {
  try {
    ide.zip(res, req.params.name).catch(() => {});
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

/** POST /api/ide/build-load { project, experiment_id? } – build and start (output for the web console) */
app.post('/api/ide/build-load', express.json({ limit: '1kb' }), (req, res) => {
  let dir;
  try {
    dir = ide.projectDir(String(req.body?.project || ''));
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (!fs.existsSync(dir)) return res.status(404).json({ error: `Unknown project: ${req.body.project}` });
  const args = [path.join(cfg.r4mcRoot, 'tools', 'r4mc.mjs'), 'load', dir, '--debug-elf', path.join(cfg.workspaceDir, '.debug', 'firmware.elf')];
  const expId = req.body?.experiment_id;
  if (expId && experiments.isValidId(expId)) args.push('--experiment', expId);
  const p = spawn(process.execPath, args, {
    cwd: dir,
    env: {
      ...process.env,
      R4MC_URL: `http://127.0.0.1:${cfg.httpPort}${BASE}`,
      R4MC_WORKSPACE: cfg.workspaceDir,
      R4MC_ROOT: cfg.r4mcRoot,
    },
  });
  let out = '';
  p.stdout.on('data', (b) => (out += b));
  p.stderr.on('data', (b) => (out += b));
  p.on('error', (e) => res.status(500).json({ error: e.message, output: out }));
  p.on('close', (code) => {
    // labelled point in the history (only if something changed since the last snapshot)
    if (history.enabled) {
      history.snapshot(`Build & load ${path.basename(dir)}: ${code === 0 ? 'ok' : 'error'}`).catch(() => {});
    }
    const output = out.split(cfg.workspaceDir + '/').join(''); // shorter: paths relative to the workspace
    if (code === 0) return res.json({ ok: true, output, experiment: activeExperiment ? experiments.publicView(activeExperiment) : null });
    const lines = output.trim().split('\n').filter(Boolean);
    // first compiler error (file:line: error: …), otherwise the last line (r4mc: …)
    const first = lines.find((l) => /:\d+(:\d+)?: (fatal )?error:/.test(l)) || lines.pop() || 'Build failed';
    res.status(422).json({ ok: false, error: first.replace(/^r4mc: /, ''), output });
  });
});

// ---------------------------------------------------------------------------
// History of the projects (lib/history.js, webconsole/history/server.js)
// ---------------------------------------------------------------------------
const historyError = (res) => (e) => res.status(e.status || 500).json({ error: e.message });

app.get('/api/history/status', async (_req, res) => {
  if (!history.enabled) return res.json({ enabled: false });
  try {
    res.json({ enabled: true, ...(await history.status()) });
  } catch (e) {
    res.json({ enabled: true, ok: false, error: e.message });
  }
});
app.get('/api/history/log', (req, res) => {
  history.log(req.query.project).then((r) => res.json(r), historyError(res));
});
app.get('/api/history/projects', (_req, res) => {
  history.projects().then((r) => res.json(r), historyError(res));
});
app.get('/api/history/deleted', (req, res) => {
  history.deleted(req.query.project).then((r) => res.json(r), historyError(res));
});
app.get('/api/history/diff', (req, res) => {
  history.diff(req.query.rev, req.query.path).then((r) => res.json(r), historyError(res));
});
app.get('/api/history/file', (req, res) => {
  history.file(req.query.rev, req.query.path).then((b) => res.type('text/plain; charset=utf-8').send(b), historyError(res));
});
/** POST /api/history/restore { rev, path } (one file) or { rev, project } (whole project), whenText = time shown */
app.post('/api/history/restore', express.json({ limit: '2kb' }), (req, res) => {
  const { rev, path: file, project, whenText } = req.body || {};
  history.restore({ rev, file, project: file ? undefined : project, whenText }).then((r) => res.json(r), historyError(res));
});
/** POST /api/history/snapshot – "save a snapshot now" (button in the history panel) */
app.post('/api/history/snapshot', (_req, res) => {
  history.snapshot('Saved by hand').then((r) => res.json(r), historyError(res));
});

app.use('/ide', ide.httpMiddleware());

/**
 * POST /api/solution  { experiment_id }  – Musterlösung des Versuchs starten (sim/solutions/*.elf),
 * damit Studierende das erwartete Verhalten mit ihrem eigenen Programm vergleichen können.
 */
app.post('/api/solution', express.json({ limit: '1kb' }), async (req, res) => {
  const id = req.body && req.body.experiment_id;
  let exp;
  try {
    exp = experiments.load(cfg.simDir, cfg.experimentsSubdir, id);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
  if (!exp) return res.status(400).json({ error: `Unknown experiment: ${id}` });
  if (!exp.solutionPath) return res.status(400).json({ error: 'There is no reference solution for this experiment' });
  if (!fs.existsSync(exp.solutionPath) || !isElf(exp.solutionPath)) {
    return res.status(404).json({
      error: `Reference solution not built (${path.basename(exp.solutionPath)} is missing). Build it in the repository with tools/build-solutions.sh`,
    });
  }
  try {
    await exclusive(async () => {
      uart.detach('renode-restart');
      control.detach();
      await renode.stop({ restoreIdle: false });
      fs.copyFileSync(exp.solutionPath, cfg.elfPath);
      await startExperiment(exp);
      activeIsSolution = true;
    });
    console.log(`[server] experiment "${exp.id}" is running with the reference solution`);
    res.status(200).json({ status: 'running', solution: true, experiment: experiments.publicView(exp) });
  } catch (e) {
    console.error(`[server] starting the reference solution failed: ${e.message}`);
    const log = renode.logTail.slice(-30);
    await renode.stop().catch(() => {});
    await attachIdleControl();
    res.status(500).json({ error: e.message, log });
  }
});

app.post('/api/stop', async (_req, res) => {
  await exclusive(async () => {
    uart.detach('renode-stop');
    control.detach();
    activeExperiment = null;
    await renode.stop(); // restoreIdle: GDB server stays reachable on 3030
    await attachIdleControl(); // idle machine: Simulations-Anzeige bleibt bedienbar
  });
  res.json({ status: 'stopped' });
});

/**
 * POST /api/reset – MCU neu starten (sysbus.sysctl ResetMcu). Works with a running experiment and in
 * the idle state, e.g. after "load" in GDB when the simulation was started by the GDB connection:
 *   curl -X POST http://localhost:3000/api/reset
 * (Windows PowerShell: "curl" is an alias for Invoke-WebRequest – use curl.exe or
 *  Invoke-WebRequest -Method Post there)
 */
app.post('/api/reset', async (_req, res) => {
  try {
    if (!renode.running) return res.status(409).json({ error: 'Renode is not running' });
    // Monitor-Befehl über die Control-Bridge, wenn die hängend ist (sondern Backlog-Kollision, s.o.)
    if (control.attached) await control.runMonitor('sysbus.sysctl ResetMcu');
    else await renode.runMonitor('sysbus.sysctl ResetMcu');
    res.json({ status: 'reset' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Static React frontend + SPA fallback. Hashed assets may be cached for an hour, but
// index.html must always be revalidated – otherwise, after a rebuild, the browser keeps
// the cached index.html for up to 1 h and loads the old JS bundle (stale UI).
// index.html gets <base href> and the run-time settings (BASE_PATH, WebSockets through this port)
// so that one build works at the root and under any prefix.
let indexCache = { mtime: 0, html: null };
function sendIndex(res) {
  const file = path.join(cfg.publicDir, 'index.html');
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return res.status(404).send('Frontend not built (public/index.html is missing)');
  }
  if (st.mtimeMs !== indexCache.mtime) {
    const settings = JSON.stringify({ base: BASE, wsSameOrigin: true }).replace(/</g, '\\u003c');
    const inject = `<base href="${BASE}/"><script>window.__R4MC__=${settings}</script>`;
    indexCache = { mtime: st.mtimeMs, html: fs.readFileSync(file, 'utf8').replace(/<head>/i, (m) => `${m}${inject}`) };
  }
  res.set('Cache-Control', 'no-cache').type('html').send(indexCache.html);
}
app.get(['/', '/index.html'], (_req, res) => sendIndex(res));
app.use(
  express.static(cfg.publicDir, {
    index: false,
    maxAge: '1h',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  }),
);
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  sendIndex(res);
});

const server = root.listen(cfg.httpPort, () => {
  console.log(`[server] HTTP on port ${cfg.httpPort}${BASE ? ` under ${BASE}/` : ''}`);
  console.log(`[server] simulator: ${cfg.simDir} (experiments in ${cfg.experimentsSubdir}/)`);
  ide.start();
});
// WebSockets through the HTTP port: <base>/ws/uart, <base>/ws/control (also on their own ports
// 3333/3334 unless UART_WS_PORT/CONTROL_WS_PORT=0) and the IDE (<base>/ide/)
server.on('upgrade', (req, socket, head) => {
  const p = (req.url || '').split('?')[0].replace(/\/+$/, '');
  if (p === `${BASE}/ws/uart`) return uart.wss.handlePathUpgrade(req, socket, head);
  if (p === `${BASE}/ws/control`) return control.wss.handlePathUpgrade(req, socket, head);
  if (!ide.handleUpgrade(req, socket, head)) socket.destroy();
});

// ---------------------------------------------------------------------------
// Auto-pause (AUTO_PAUSE_SECONDS): no browser connected for a while -> pause the simulation,
// a browser connects again -> continue. Only a simulation that was running is paused (a pause the
// user made stays), and not while a debugger (GDB) is connected.
// ---------------------------------------------------------------------------
let autoPaused = false;
let autoPauseTimer = null;
async function autoPauseNow() {
  autoPauseTimer = null;
  if (control.clientCount > 0 || autoPaused || !renode.running || !control.attached || control.stopped) return;
  try {
    if (cfg.renodeGdbPort > 0) {
      const g = await control.gdbState(cfg.renodeGdbPort).catch(() => ({}));
      if (g && g.connected) return;
    }
    await control.runMonitor('pause');
    autoPaused = true;
    console.log('[server] no browser connected – simulation paused (AUTO_PAUSE_SECONDS)');
  } catch (e) {
    console.error(`[server] auto-pause failed: ${e.message}`);
  }
}
async function autoResume() {
  if (!autoPaused) return;
  autoPaused = false;
  try {
    if (renode.running && control.attached && !control.stopped) {
      await control.runMonitor('start');
      console.log('[server] browser connected – simulation continues');
    }
  } catch (e) {
    console.error(`[server] continuing after auto-pause failed: ${e.message}`);
  }
}
/** A new simulation runs: pause it again later if no browser is connected */
function rearmAutoPause() {
  if (cfg.autoPauseSeconds <= 0) return;
  autoPaused = false;
  if (control.clientCount === 0 && !autoPauseTimer) {
    autoPauseTimer = setTimeout(() => autoPauseNow(), cfg.autoPauseSeconds * 1000);
  }
}
if (cfg.autoPauseSeconds > 0) {
  control.onClientCount = (n) => {
    if (n > 0) {
      if (autoPauseTimer) clearTimeout(autoPauseTimer);
      autoPauseTimer = null;
      autoResume();
    } else if (!autoPauseTimer) {
      autoPauseTimer = setTimeout(() => autoPauseNow(), cfg.autoPauseSeconds * 1000);
    }
  };
  // also without any browser since the start
  autoPauseTimer = setTimeout(() => autoPauseNow(), cfg.autoPauseSeconds * 1000);
}

// Renode gleich starten: Modelle übersetzen und – bei RENODE_GDB_PORT>0 – die Idle-Maschine laden,
// damit der GDB-Server auf Port 3030 schon vor dem ersten Upload erreichbar ist (damit wartet auch
// startExperiment auf das Vorab-Laden); danach das Control-WebSocket an die Idle-Maschine hängen
exclusive(() => renode.boot().then(attachIdleControl)).catch((e) => console.error(`[server] pre-starting Renode failed: ${e.message}`));

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------
async function shutdown(sig) {
  console.log(`[server] ${sig} – fahre herunter`);
  server.close();
  ide.stop();
  uart.close();
  control.close();
  await renode.kill().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
