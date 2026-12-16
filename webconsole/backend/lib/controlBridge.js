'use strict';

const zlib = require('zlib');
const { WebSocket } = require('ws');
const { createWss } = require('./wsServer');
const { MonitorClient } = require('./monitorClient');
const { QueryClient } = require('./queryClient');
const experiments = require('./experiments');
const registers = require('./registers');

const FB_RE = /FB:(\d+)x(\d+):([01])([01]):([A-Za-z0-9+/=]+)/;
const LED_RE = /^LED(\d)=([01])$/;
const LED_LEVEL_RE = /^LEDB(\d)=(\d+|-)$/;   // Helligkeit in Promille bei PWM, "-" = wieder nur an/aus
const PD_RE = /PD:(\d+):(\d+):(\d+):(\d+):([A-Za-z0-9+/=]+)/;
const EV_RE = /EV:(\d+):(\d+):(\d+):(\d+):([\d,;]*)/;
// Flanken einer Leitung (sim/models/UartLine.cs, SignalRecorder.Format):
// Zustand der Simulation (TivaSysCtl.GetStatus, GetCpuRegisters, ReadMemory, PeekRegisters)
// warnings about a peripheral access (size not supported, no clock …) – may come from the debugger
const ACCESS_RE = /Attempted (Byte|Word|DoubleWord|QuadWord) (read|write)|isn't supported by the peripheral|without clock|before the (port|module) is ready|[Uu]nhandled (read|write)/;
const ST_RE = /ST:(\d+):(\d+):(\d+):(\d+):(\w+|-):([01]):(\d+):([0-9A-F]+):(\S*)/;
const CR_RE = /CR:(\S*)/;
// Einzelschritt (TivaSysCtl.StepCpu): SS:<erledigt>:<ok|more|wfi|err>:<PC>
const SS_RE = /SS:(\d+):(\w+):([0-9A-F]+)/;
const MAX_STEPS = 10000;
// CPU-Statistik (TivaSysCtl.GetCpuStats)
const CS_RE = /CS:(\d+):(\d+):(\d+):(\d+):(\d+):(\d+):([01]):(\d+):([\d.,]+):(\S*)/;
const MEM_RE = /MEM:([0-9A-F]{8}):([0-9A-F]*)|MEM:ERR:(.*)/;
const PR_RE = /PR:(\S*)/;
const DIS_RE = /^0x([0-9a-fA-F]+):\s+([0-9a-fA-F]+)\s+(.*)$/;
const SYMBOL_RE = /^[A-Za-z_]\w{0,63}$/;
const LOG_RE = /\[(WARNING|ERROR)\]\s*(.*)$/;
// SE:<name>:<now ns>:<level>:<baud>:<format>:<lost>:<t0>,<l>;<dt>,<l>;...
const SE_RE = /SE:([a-z0-9_.]+):(\d+):([01]):([\d.]+):([^:\s]+):(\d+):([\d,;]*)/g;
const BCD_RE = /BCD:([0-9A-F-]{4}):([01]{2}):([0-9A-F]{2})/;
const CIO_RE = /CIO:([A-Za-z0-9+/=]*)/;
const SC_RE = /SC:(\d+):([A-Z0-9,]*):([0-9,]*):([\d,;]*):(\d+)/;
// Pins des TM4C1294NCPDT (128 Pins), Datenblatt Tabelle 26-5
const PORT_PINS = { A: 8, B: 6, C: 8, D: 8, E: 6, F: 5, G: 2, H: 4, J: 2, K: 8, L: 8, M: 8, N: 6, P: 6, Q: 5 };
const isPin = (p) => typeof p === 'string' && /^P[A-Q][0-7]$/.test(p) && PORT_PINS[p[1]] > +p[2];
const SCOPE_PATH = 'sysbus.scope';
const MAX_SCOPE_SOURCES = 5; // CH1..CH4 + externer Trigger
// Sammelabfrage (TivaSysCtl.Batch): Trenner der Antworten, höchstens so viele Zeichen Base64 je
// Monitor-Zeile
const BATCH_SEPARATOR = '<<<BATCH>>>';
const BATCH_MAX_CHARS = 3000;

/**
 * Monitor mit vorab geholten Antworten: execute(cmd) liefert die Antwort aus der Sammelabfrage, wenn
 * genau dieser Befehl dort enthalten war (in derselben Reihenfolge), sonst wie gewohnt einzeln.
 * So bleibt der Poll-Code unverändert, und Renode bekommt je Runde nur einen Monitor-Befehl.
 */
class PrefetchedMonitor {
  constructor(mon, cache) {
    this.mon = mon;
    this.cache = cache;
  }

  execute(cmd, ...rest) {
    const list = this.cache.get(cmd);
    if (list && list.length) return Promise.resolve(list.shift());
    return this.mon.execute(cmd, ...rest);
  }
}
// Renode-Logzeile: "[12:00:00.0000] [WARNING] tm4c1294/gpioM: GPIO Port M: ..."
const DIAG_RE = /\[(WARNING|ERROR)\]\s*(.*)$/;
const CIO_HISTORY_BYTES = 16384;
const MAX_DIAGNOSTICS = 100;

/**
 * Control-WebSocket (Port 3334) – die "Monitor-Brücke" zwischen Browser und Renode.
 *
 *  Browser --JSON--> Backend --Monitor-Befehl--> Renode (Telnet-Monitor, Port 1234)
 *  Renode  --LED-Bridge (ws://127.0.0.1:9000, sim/models/WebSocketBridge.cs)--> Backend --JSON--> Browser
 *  Renode  --Polling (OLED-Framebuffer, Pendeldisplay, LEDs mit "path")--> Backend --JSON--> Browser
 *
 * Client -> Server
 *   { type: "button", id, pressed }            Taster (id aus der Versuchs-JSON)
 *   { type: "keypad", row, col, pressed }      Keypad: Zeile/Spalte der Matrix, nicht die Taste
 *   { type: "sensor", value }                  Distanz in cm
 *   { type: "analog", id, value }              Spannung in V am AIN-Pin des Elements "id" (Versuchs-
 *                                              element "analog"); Monitor: sysbus.adc0 SetVoltage <AIN> <V>
 *   { type: "pendulum", frequency }            Pendelfrequenz in Hz (Pendeldisplay)
 *   { type: "uartconfig", id?, baud, format }  setting of the UART device "id" (experiment element
 *                                              type "uart"; without id: the first device), e.g. 9600,
 *                                              "7N1"; also valid after restarts of Renode. Characters
 *                                              to and from a device go over the UART WebSocket
 *                                              (ws://<host>:3333/?id=<device id>), not over this socket.
 *   { type: "subscribe", signals: [name, …] }  Flanken dieser Leitungen abonnieren (Oszilloskop)
 *   { type: "unsubscribe", signals: [name, …] }
 *   { type: "reset" }                          Reset-Taster: nur der Mikrocontroller startet neu
 *   { type: "watch", sim: true|false, memory?: { addr, count }, periph? }
 *                                              Simulations-Anzeige an/aus (Zustand alle 500 ms);
 *                                              memory.addr = Zahl oder Symbolname aus der ELF-Datei,
 *                                              periph = Modulname aus "simmeta" (z. B. "UART0")
 *   { type: "cpuStatsReset" }                  CPU-Statistik (Schlaf/ISR/Normalbetrieb) neu beginnen
 *   { type: "pause" } | { type: "continue" } | { type: "step", count }
 *                                              Ausführung anhalten, fortsetzen, count Befehle ausführen.
 *                                              Schläft die CPU (WFI), läuft ein Schritt bis zum nächsten
 *                                              Interrupt (wie am Board); alle Peripherie läuft mit.
 *   { type: "clearDiagnostics" }               Diagnose-Liste leeren
 *   { type: "scope", sources: ["PD0", …] }     Oszilloskop: Pins, die dieser Browser sehen will (max. 5,
 *                                              [] = Oszilloskop aus). Aufgezeichnet wird die Vereinigung
 *                                              aller Browser (sim/models/Oscilloscope.cs).
 * Server -> Client
 *   { type: "hello", experiment, renode, leds, fb, pd, uartConfig: { [device id]: { baud, format } } }
 *   { type: "leds", states: { [id]: boolean }, levels: { [id]: 0..1 } }   levels nur für LEDs mit PWM
 *   { type: "fb", width, height, on, invert, data }   data = Base64, SSD1306-Page-Format
 *   { type: "pd", columns, periodUs, phase, leds, data }
 *                                                     Pendeldisplay: phase = 1/10000 halbe Schwingung
 *                                                     (0..19999), leds = LED-Zustand jetzt,
 *                                                     data = Base64, erst alle Spalten
 *                                                     links->rechts, dann rechts->links (Bit n = LED n)
 *   { type: "pdev", now: [t, phi, leds, periodUs], ev: [[t, phi, leds, periodUs], …], frozen }
 *                                                     Pendel-Ereignisse seit dem letzten Abruf (LED-Wechsel
 *                                                     mit virtueller Zeit t in us und Phase phi in 1/10000
 *                                                     halber Schwingung) für die Wiedergabe im Browser;
 *                                                     frozen = virtuelle Zeit steht (Pause/Einzelschritt):
 *                                                     Anzeige zeigt genau den Zeitpunkt t der CPU
 *   { type: "uartconfig", id, baud, format }  current setting of UART device "id" (to all)
 *   { type: "signals", signals: [{ name, label, idle, protocol? }] }
 *                                                     Leitungen des Versuchs; protocol = { kind: "uart",
 *                                                     baud, format } (Einstellung des Senders); nach dem
 *                                                     Verbinden, nach subscribe und bei Änderungen
 *   { type: "edges", name, now, level, edges: [[t, level], …], lost? }
 *                                                     Flanken einer abonnierten Leitung seit dem letzten
 *                                                     Abruf; t und now in ns virtueller Zeit, level = Pegel
 *                                                     bei now; bis now ist die Leitung vollständig bekannt
 *   { type: "sim", firmware, experiment, renode, time, cpu, resets, uarts, warnings }
 *                                                     uarts = [{ id, uart, mcu: { baud, format }, device: { baud, format } }]
 *                                                     Zustand der Simulation (nur an Clients mit watch)
 *                                                     dazu je Client: regs (Kernregister), disasm (nur
 *                                                     angehalten), memory, periph
 *   { type: "simmeta", modules: [name, …] }           Module für die Peripherie-Register-Ansicht
 *   { type: "reset" }                                 Reset wurde ausgelöst
 *   { type: "bcd", digits, enable, data }      BCD-Anzeige: digits = 4 Zeichen (0-9, A-F, "-" = dunkel),
 *                                                     enable = "<EN links><EN rechts>", data = D7..D0 hex
 *   { type: "cio", data }                             printf-Ausgabe (CCS-Konsole), Base64; im hello: cio = alles bisher
 *   { type: "diag", level, message, count }           Warnung/Fehler aus Renode (Fehlkonfiguration usw.);
 *                                                     im hello: diagnostics = [{level, message, count}]
 *   { type: "scope", now, pins, levels, ev, dropped }
 *                                                     Oszilloskop (nur an Browser mit Quellen): now = virtuelle
 *                                                     Zeit in ns, pins/levels = aufgezeichnete Pins und ihr Pegel
 *                                                     jetzt (0 LOW, 1 HIGH, 2 offen), ev = flach [i, dt ns, Pegel, …]
 *                                                     (i = Index in pins, dt seit dem vorigen Wechsel bzw. seit
 *                                                     Start), dropped = verlorene Wechsel (Puffer voll)
 *   { type: "renode", state: "running" | "stopped" }
 *   { type: "error", message }
 */
class ControlBridge {
  constructor({ wsPort, renodeHost, monitorPort, queryPort, pollIntervalMs, headerPath }) {
    this.registers = registers.load(headerPath);
    this.renodeHost = renodeHost;
    this.monitorPort = monitorPort;
    this.queryPort = queryPort;
    this._diagQueue = []; // peripheral access warnings waiting for the CPU state (see diagnostic())
    this._diagCheck = null;
    this.query = null; // Abfrage-Port (TivaSysCtl.ServeQueries), sonst Sammelabfrage über den Monitor
    this.pollIntervalMs = pollIntervalMs;
    this.monitor = null;
    this.experiment = null; // vollständige Konfiguration (mit Renode-Pfaden)
    this.ledStates = {};
    this.ledLevels = {};
    this.lastFrame = null;
    this.lastPendulum = null;
    this.lastBcd = null;
    this.cioHistory = Buffer.alloc(0);
    this.diagnostics = [];
    this.pollTimer = null;
    this.polling = false;
    this.ledSocket = null;
    this.ledRetry = null;
    // Setting of each UART device chosen in the browser ("<experiment id>/<device id>" -> { baud,
    // format }); without one, the start value from the experiment JSON applies.
    this.uartSettings = new Map();
    // chosen before any experiment ran (uartconfig without experiment): applies to the first device
    // of the next started experiment
    this.pendingUartSetting = null;
    this.lastExperimentId = null;
    this.signalInfo = {}; // name -> { baud, format } laut Modell
    this.freshPaths = new Set(); // Pfade, deren alter Flankenpuffer beim nächsten Abruf verworfen wird
    this.firmware = null; // { name, size, sha256, loadedAt } – setzt server.js beim Upload
    this.gdbFirmwareName = null; // Dateiname der per GDB "load" geladenen Firmware (nur Anzeige, server.js setzt ihn)
    this.previewExperiment = null; // () => experiment selected in the preview (server.js); its UART devices in the idle machine
    this.renodeVersion = null;
    this.warnings = []; // [{ level, text, count, last }] aus dem Renode-Log
    this.startedAt = null;
    this.lastSim = null;
    this.pollCount = 0;
    this.stopped = false; // angehalten (Pause oder Einzelschritt, auch: Schritt wartet auf Interrupt)
    this.frozen = false; // virtuelle Zeit steht (Pause oder Einzelschritt)
    this.wakePending = false; // Schritt über WFI: Simulation läuft bis zum Aufwachen, hält dann selbst
    this.stepGen = 0; // erhöht bei Pause/Weiter/Reset: bricht eine laufende Schrittfolge ab
    this.symbols = new Map();
    this.scopeProbes = ''; // in Renode eingestellte Pins (Komma-Liste)

    this.wss = createWss(wsPort, 'control');
    this.wss.on('connection', (ws) => this._onClient(ws));
    /** Called with the number of connected browsers after every change (server.js: auto-pause) */
    this.onClientCount = null;
  }

  /**
   * Remember the setting of a UART device of an experiment that is NOT running (preview before the
   * start, POST /api/terminal). Applies at the next start of this experiment.
   */
  rememberTerminalSettings(expId, deviceId, baud, format) {
    if (!experiments.isValidUartSettings(baud, format)) throw new Error('Invalid terminal settings');
    if (this.attached && this.experiment && this.experiment.id === expId) {
      throw new Error('The experiment is running – change the settings in the UART monitor');
    }
    this.uartSettings.set(`${expId}/${deviceId}`, { baud, format });
    return { id: deviceId, baud, format };
  }

  /** UART devices whose setting applies now: the experiment's, in the idle machine the preview's */
  _uartDevices() {
    const exp = this.experiment;
    if (exp && exp.id === 'idle') {
      const prev = typeof this.previewExperiment === 'function' ? this.previewExperiment() : this.previewExperiment;
      return { exp: prev, devices: (prev && prev.uarts) || [] };
    }
    return { exp, devices: (exp && exp.uarts) || [] };
  }

  /**
   * In the idle machine every UART has a device sysbus.uartN.hostN (115200 8N1). Give the devices
   * of the experiment selected in the preview their setting (server.js after attaching).
   */
  async applyIdleUartSettings() {
    if (!this.attached || !this.experiment || this.experiment.id !== 'idle') return;
    const { exp, devices } = this._uartDevices();
    const settings = this.terminalSettings(exp) || {};
    for (const d of devices) {
      const st = settings[d.id];
      if (!st) continue;
      await this.monitor.execute(`${d.path} TerminalBaudRate ${st.baud}`, { priority: true });
      await this.monitor.execute(`${d.path} Format "${st.format}"`, { priority: true });
    }
  }

  get attached() {
    return !!(this.monitor && this.monitor.connected);
  }

  _send(ws, msg) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  _broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const ws of this.wss.clients) if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }

  /** Setting of every UART device: choice in the browser or start value from the JSON file */
  terminalSettings(exp = this.experiment) {
    if (!exp || !exp.uarts || exp.uarts.length === 0) return null;
    return Object.fromEntries(exp.uarts.map((d, i) => [
      d.id,
      this.uartSettings.get(`${exp.id}/${d.id}`) || (i === 0 && this.pendingUartSetting) || { baud: d.baud, format: d.format },
    ]));
  }

  _signalsMessage() {
    const sigs = (this.experiment && this.experiment.signals) || [];
    return {
      type: 'signals',
      signals: sigs.map((sig) => {
        const info = this.signalInfo[sig.name];
        const d = { name: sig.name, label: sig.label || sig.name, idle: 1 };
        if (info && info.baud > 0) d.protocol = { kind: 'uart', baud: info.baud, format: info.format };
        return d;
      }),
    };
  }

  /** Vor jedem Start von Renode: Meldungen des vorigen Laufs vergessen */
  resetLog() {
    this.warnings = [];
    this.renodeVersion = null;
  }

  /** Zeile aus dem Renode-Log (renodeManager 'log'): Version und Warnungen merken */
  onRenodeLog(line) {
    const v = /Renode, version (\S+)/.exec(line);
    if (v) this.renodeVersion = v[1];
    const m = LOG_RE.exec(line);
    if (!m) return;
    // Meldungstext ohne Zeitstempel; gleiche Meldungen zählen statt wiederholen
    const text = m[2].replace(/\s+/g, ' ').slice(0, 400);
    const old = this.warnings.find((w) => w.text === text);
    if (old) {
      old.count++;
      old.last = Date.now();
    } else {
      this.warnings.push({ level: m[1] === 'ERROR' ? 'error' : 'warning', text, count: 1, last: Date.now() });
      if (this.warnings.length > 30) this.warnings.shift();
    }
  }

  _watchers() {
    return [...this.wss.clients].filter((ws) => ws.readyState === WebSocket.OPEN && ws.watchSim);
  }

  _subscribedPaths() {
    const names = new Set();
    for (const ws of this.wss.clients) for (const n of ws.signals || []) names.add(n);
    const sigs = (this.experiment && this.experiment.signals) || [];
    return [...new Set(sigs.filter((sig) => names.has(sig.name)).map((sig) => sig.path))];
  }

  _hello() {
    return {
      type: 'hello',
      experiment: experiments.publicView(this.experiment),
      renode: this.attached ? 'running' : 'stopped',
      leds: this.ledStates,
      ledLevels: this.ledLevels,
      fb: this.lastFrame,
      pd: this.lastPendulum,
      uartConfig: this.terminalSettings(this._uartDevices().exp),
      bcd: this.lastBcd,
      cio: this.cioHistory.toString('base64'),
      diagnostics: this.diagnostics,
    };
  }

  /** Neue Renode-Instanz: Diagnose und printf-Ausgabe des vorigen Laufs verwerfen. */
  resetDiagnostics() {
    this.diagnostics = [];
    this.cioHistory = Buffer.alloc(0);
    this._broadcast({ type: 'diagReset' });
  }

  /** Renode-Logzeile; Warnungen und Fehler gehen an alle Browser (gleiche Meldung: Zähler). */
  diagnostic(line) {
    const m = DIAG_RE.exec(line);
    if (!m) return;
    const level = m[1] === 'ERROR' ? 'error' : 'warning';
    const message = m[2].trim();
    if (!message) return;
    // Idle machine (GDB server, no experiment): the UART config/pin warnings of the model
    // ("firmware is set to 0 baud", "PA0 is not configured as U0RX", ...) are meaningless
    // there - no firmware has configured the UARTs (firmware arrives via GDB "load" only).
    // Note: the message still carries Renode's object prefix ("tm4c1294/uart0: UART0: ...").
    if (this.experiment && this.experiment.id === 'idle' && /UART\d+: (the firmware is set to|characters arrive|transmitting, but|configuration is now correct)/.test(message)) return;
    if (!ACCESS_RE.test(message)) return this._pushDiagnostic(level, message);
    // Peripheral access warnings: while a debugger (GDB/IDE) holds the CPU, the program cannot have
    // made the access – the debugger's memory/peripheral views read registers (often byte by byte).
    // Those are shown as "debugger access", not as an error of the program. Checked in batches.
    this._diagQueue.push({ level, message });
    if (!this._diagCheck) {
      this._diagCheck = this._flushAccessDiagnostics().finally(() => {
        this._diagCheck = null;
      });
    }
  }

  /** Is the CPU stopped (Step/Paused) right now? Cached for 300 ms (a burst of debugger reads) */
  async _cpuStopped() {
    const exp = this.experiment;
    if (!exp || !exp.status) return false;
    const now = Date.now();
    if (this._stoppedCache && now - this._stoppedCache.at < 300) return this._stoppedCache.value;
    let value = false;
    try {
      const cmd = `${exp.status.path} GetStatus`;
      const cache = await this._prefetch(this.monitor, [cmd]);
      const st = ST_RE.exec((cache.get(cmd) || [])[0] || '');
      value = !!st && (st[5] === 'Step' || st[5] === 'Paused');
    } catch {
      value = false;
    }
    this._stoppedCache = { at: Date.now(), value };
    return value;
  }

  async _flushAccessDiagnostics() {
    await new Promise((r) => setTimeout(r, 20)); // collect the burst
    while (this._diagQueue.length) {
      const batch = this._diagQueue.splice(0);
      const stopped = await this._cpuStopped();
      for (const d of batch) this._pushDiagnostic(stopped ? 'debugger' : d.level, d.message);
    }
  }

  _pushDiagnostic(level, message) {
    let d = this.diagnostics.find((x) => x.message === message && x.level === level);
    if (d) d.count += 1;
    else {
      d = { level, message, count: 1 };
      this.diagnostics.push(d);
      if (this.diagnostics.length > MAX_DIAGNOSTICS) this.diagnostics.shift();
    }
    this._broadcast({ type: 'diag', ...d });
  }

  _onClient(ws) {
    ws.signals = new Set();
    ws.scopeSources = [];
    ws.on('close', () => {
      this._updateScopeProbes().catch(() => {});
      this._clientCountChanged();
    });
    this._clientCountChanged();
    this._send(ws, this._hello());
    if (this.experiment) this._send(ws, this._signalsMessage());
    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return this._send(ws, { type: 'error', message: 'Invalid JSON' });
      }
      try {
        if (msg && msg.type === 'scope') return await this._scopeSources(ws, msg.sources);
        await this._handle(msg, ws);
      } catch (e) {
        this._send(ws, { type: 'error', message: e.message });
      }
    });
  }

  /** Übersetzt ein UI-Kommando in Renode-Monitor-Befehle (Pfade nur aus der Versuchs-Konfiguration). */
  async _handle(msg, ws) {
    switch (msg.type) {
      case 'subscribe':
      case 'unsubscribe': {
        const names = Array.isArray(msg.signals) ? msg.signals.filter((n) => typeof n === 'string') : [];
        const before = new Set(this._subscribedPaths());
        for (const n of names) {
          if (msg.type === 'subscribe') ws.signals.add(n);
          else ws.signals.delete(n);
        }
        // Neu abgefragte Pfade: Flanken aus der Zeit ohne Abonnenten verwerfen
        for (const p of this._subscribedPaths()) if (!before.has(p)) this.freshPaths.add(p);
        if (msg.type === 'subscribe' && this.experiment) this._send(ws, this._signalsMessage());
        return;
      }
      case 'watch': {
        const was = ws.watchSim;
        ws.watchSim = !!msg.sim;
        ws.simMemory = null;
        if (msg.memory && (typeof msg.memory.addr === 'number' || typeof msg.memory.addr === 'string')) {
          const count = Math.max(16, Math.min(1024, Math.round(Number(msg.memory.count) || 128)));
          ws.simMemory = { addr: msg.memory.addr, count };
        }
        ws.simPeriph = typeof msg.periph === 'string' && this.registers.byModule[msg.periph] ? msg.periph : null;
        if (ws.watchSim && !was) this._send(ws, { type: 'simmeta', modules: this.registers.modules });
        if (ws.watchSim && this.attached && this.experiment) this._pollSimSoon();
        return;
      }
      case 'uartconfig': {
        const baud = Number(msg.baud);
        const format = String(msg.format || '').toUpperCase();
        if (!experiments.isValidUartSettings(baud, format)) throw new Error('Invalid terminal settings');
        const { exp, devices } = this._uartDevices();
        if (!exp && msg.id === undefined) {
          // no experiment has run yet: remember for the first device of the next start
          this.pendingUartSetting = { baud, format };
          this._broadcast({ type: 'uartconfig', id: null, baud, format });
          return;
        }
        const dev = msg.id !== undefined ? devices.find((d) => d.id === msg.id) : devices[0];
        if (!exp || !dev) throw new Error(msg.id !== undefined ? `Unknown UART device: ${msg.id}` : 'This experiment has no UART device');
        this.uartSettings.set(`${exp.id}/${dev.id}`, { baud, format });
        if (this.attached) {
          const mon = this.monitor;
          try {
            await mon.execute(`${dev.path} TerminalBaudRate ${baud}`, { priority: true });
            await mon.execute(`${dev.path} Format "${format}"`, { priority: true });
          } catch (e) {
            // Renode wurde gerade neu gestartet: Die Einstellung ist gespeichert und wird beim Start gesetzt
            if (this.monitor === mon && this.attached) throw e;
          }
        }
        this._broadcast({ type: 'uartconfig', id: dev.id, baud, format });
        return;
      }
      case 'clearDiagnostics':
        this.diagnostics = [];
        this._broadcast({ type: 'diagReset' });
        return;
      default:
    }
    if (!this.attached || !this.experiment) throw new Error('Renode is not running');
    const exp = this.experiment;
    const run = (cmd) => this.monitor.execute(cmd, { priority: true });

    switch (msg.type) {
      case 'button': {
        const btn = (exp.buttons || []).find((b) => b.id === msg.id);
        if (!btn) throw new Error(`Unknown push button: ${msg.id}`);
        const pressed = !!msg.pressed;
        if (btn.path) {
          // Renode-Peripherie Miscellaneous.Button
          await run(`${btn.path} ${pressed ? 'Press' : 'Release'}`);
        } else if (pressed) {
          // Gedrückt: Taster verbindet den Pin mit GND (activeLow) bzw. VCC
          await run(`${btn.port} OnGPIO ${btn.pin} ${!btn.activeLow}`);
        } else {
          // Losgelassen: Pin ist offen – nur der Pull-up/-down der Firmware bestimmt den Pegel
          await run(`${btn.port} ReleaseInput ${btn.pin}`);
        }
        break;
      }
      case 'keypad': {
        const kp = exp.keypad;
        if (!kp) throw new Error('This experiment has no keypad');
        const rows = kp.layout.length;
        const cols = kp.layout[0].length;
        const { row, col } = msg;
        if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0 || row >= rows || col >= cols) {
          throw new Error('Invalid keypad position');
        }
        // sim/models/KeypadMatrix.cs verbindet Zeile und Spalte elektrisch
        await run(`${kp.path} SetKey ${row} ${col} ${!!msg.pressed}`);
        break;
      }
      case 'sensor': {
        if (!exp.sensor) throw new Error('This experiment has no sensor');
        const min = exp.sensor.min ?? 0;
        const max = exp.sensor.max ?? 400;
        const v = Math.round(Number(msg.value));
        if (!Number.isFinite(v)) throw new Error('Invalid sensor value');
        // Renode-Monitor-Syntax für "sensor.Distance = <Wert>"
        await run(`${exp.sensor.path} Distance ${Math.min(max, Math.max(min, v))}`);
        break;
      }
      case 'analog': {
        const a = (exp.analogs || []).find((x) => x.id === msg.id);
        if (!a) throw new Error(`Unknown analog input: ${msg.id}`);
        const v = Number(msg.value);
        if (!Number.isFinite(v)) throw new Error('Invalid voltage');
        const volts = Math.min(a.max ?? 3.3, Math.max(a.min ?? 0, v));
        await run(`${a.path} SetVoltage ${a.ain} ${volts.toFixed(4)}`);
        break;
      }
      case 'reset': {
        if (!exp.reset) throw new Error('This experiment has no reset');
        this.stepGen++;
        await run(`${exp.reset.path} ResetMcu`);
        // Der Reset geschieht beim nächsten Zeitschritt: angehaltene Simulation dafür fortsetzen
        if (this.stopped) await this._continue(run);
        this._broadcast({ type: 'reset' });
        this._pollSimSoon();
        break;
      }
      case 'cpuStatsReset': {
        if (!exp.status) throw new Error('This experiment has no CPU statistics');
        await run(`${exp.status.path} ResetCpuStats`);
        this.cpuStatsPrev = null;
        this._pollSimSoon();
        break;
      }
      case 'pause': {
        if (!exp.debug) throw new Error('This experiment has no debugger');
        this.stepGen++;
        await run('pause');
        this.stopped = true;
        this.frozen = true;
        this._pollSimSoon();
        break;
      }
      case 'continue': {
        if (!exp.debug) throw new Error('This experiment has no debugger');
        this.stepGen++;
        await this._continue(run);
        this._pollSimSoon();
        break;
      }
      case 'step': {
        if (!exp.debug) throw new Error('This experiment has no debugger');
        const n = Math.max(1, Math.min(MAX_STEPS, Math.round(Number(msg.count) || 1)));
        this.stopped = true;
        this.frozen = true;
        if (exp.status) await this._step(run, exp.status.path, n);
        else await run(`${exp.debug.cpu} Step ${n}`);
        this._pollSimSoon();
        break;
      }
      case 'pendulum': {
        const pd = exp.pendulum;
        if (!pd) throw new Error('This experiment has no pendulum display');
        const f = Number(msg.frequency);
        if (!Number.isFinite(f)) throw new Error('Invalid pendulum frequency');
        const hz = Math.min(pd.maxFrequency, Math.max(pd.minFrequency, f));
        // Modell erwartet die Periode in us (gerade Zahl); gilt ab dem nächsten Nulldurchgang
        const periodUs = 2 * Math.round(1e6 / hz / 2);
        await run(`${pd.path} PeriodUs ${periodUs}`);
        break;
      }
      default:
        throw new Error(`Unknown type: ${msg.type}`);
    }
  }

  /**
   * n Befehle ausführen (TivaSysCtl.StepCpu). StepCpu hält sich an ein Zeitbudget der Wanduhr
   * (Monitor-Timeout): Rest ("more") in weiteren Aufrufen, dazwischen kommen Polling und andere
   * Befehle an die Reihe. "wfi": CPU schläft noch, die Simulation läuft bis zum Aufwachen weiter
   * und hält dann von selbst an (wird in _poll erkannt).
   */
  async _step(run, path, n) {
    const gen = ++this.stepGen;
    this.wakePending = false;
    let left = n;
    while (left > 0 && gen === this.stepGen) {
      const out = await run(`${path} StepCpu ${left}`);
      const m = SS_RE.exec(out);
      if (!m) throw new Error(`Single step failed: ${out.trim().split('\n').pop()}`);
      left -= Number(m[1]);
      if (m[2] === 'wfi') {
        this.wakePending = true;
        this.frozen = false;
        return;
      }
      if (m[2] !== 'more') return;
    }
  }

  async _continue(run) {
    const exp = this.experiment;
    if (exp.status) await run(`${exp.status.path} CancelStep`);
    this.wakePending = false;
    await run(`${exp.debug ? exp.debug.cpu : 'sysbus.cpu'} ExecutionMode Continuous`);
    await run('start');
    this.stopped = false;
    this.frozen = false;
  }

  /** Zustand aus GetStatus übernehmen (Paused/Step = Zeit steht, Wake = Schritt wartet auf Interrupt) */
  _applyCpuState(state) {
    this.frozen = state === 'Paused' || state === 'Step';
    this.stopped = this.frozen || state === 'Wake';
    this.wakePending = state === 'Wake';
  }

  /** Simulations-Anzeige sofort aktualisieren (nach Pause, Schritt, Reset, neuem watch) */
  _pollSimSoon() {
    clearTimeout(this.simSoon);
    this.simSoon = setTimeout(async () => {
      if (!this.attached || !this.experiment || !this._watchers().length) return;
      try {
        await this._pollSim(this.monitor);
      } catch (e) {
        if (this.attached) console.error(`[control] sim error: ${e.message}`);
      }
    }, 30);
  }

  /** Oszilloskop: Quellen eines Browsers setzen (gilt auch, wenn Renode gerade nicht läuft) */
  async _scopeSources(ws, sources) {
    if (!Array.isArray(sources)) throw new Error('Oscilloscope: sources must be a list');
    const pins = [...new Set(sources.filter(Boolean))];
    if (pins.length > MAX_SCOPE_SOURCES) throw new Error(`Oscilloscope: at most ${MAX_SCOPE_SOURCES} sources`);
    const bad = pins.find((p) => !isPin(p));
    if (bad) throw new Error(`Oscilloscope: unknown pin ${bad}`);
    ws.scopeSources = pins;
    await this._updateScopeProbes();
  }

  /** Vereinigung der Quellen aller Browser in Renode einstellen (Format: sim/models/Oscilloscope.cs) */
  async _updateScopeProbes(force = false) {
    const all = new Set();
    for (const c of this.wss.clients) if (c.readyState === WebSocket.OPEN) (c.scopeSources || []).forEach((p) => all.add(p));
    const list = [...all].sort().join(',');
    if (!this.attached || (!force && list === this.scopeProbes)) return;
    this.scopeProbes = list;
    await this.monitor.execute(`${SCOPE_PATH} Probe "${list}"`, { priority: true });
  }

  /** Verbindet mit der neu gestarteten Renode-Instanz und startet Polling/LED-Bridge. */
  async attach(experiment, timeoutMs, isAlive) {
    this.detach();
    this.experiment = experiment;
    this.lastExperimentId = experiment.id;
    // setting chosen before any experiment ran: belongs to the first device of this one from now on
    if (this.pendingUartSetting && experiment.uarts && experiment.uarts[0]) {
      const key = `${experiment.id}/${experiment.uarts[0].id}`;
      if (!this.uartSettings.has(key)) this.uartSettings.set(key, this.pendingUartSetting);
    }
    this.pendingUartSetting = null;
    // old UART description in the experiment file (translated): warn in the Diagnostics panel
    for (const w of experiment.deprecations || []) this._pushDiagnostic('warning', w);
    this.ledStates = Object.fromEntries((experiment.leds || []).map((l) => [l.id, false]));
    this.ledLevels = {};
    this.lastFrame = null;
    this.lastPendulum = null;
    this.signalInfo = {};
    this.freshPaths.clear();
    this.startedAt = Date.now();
    this.lastSim = null;
    this.simPrev = null;
    this.stopped = false;
    this.frozen = false;
    this.wakePending = false;
    this.stepGen++;
    this.symbols = new Map();
    this.lastBcd = null;

    const mon = new MonitorClient({ host: this.renodeHost, port: this.monitorPort });
    mon.on('error', (e) => console.error(`[control] monitor error: ${e.message}`));
    mon.on('close', () => {
      console.log('[control] monitor connection closed');
      this._stopPolling();
      this._broadcast({ type: 'renode', state: 'stopped' });
    });
    await mon.connect(timeoutMs, isAlive);
    this.monitor = mon;
    // Abfrage-Port: nur wenn das Experiment ein Status-Modell hat; ohne ihn Sammelabfrage über
    // den Monitor (BatchZ) bzw. einzelne Befehle
    this.batchUnsupported = false;
    if (this.queryPort && experiment.status) {
      const q = new QueryClient({ host: this.renodeHost, port: this.queryPort });
      try {
        await q.connect(3000);
        this.query = q;
      } catch (e) {
        console.log(`[control] ${e.message} – using the monitor for queries`);
      }
    }

    // Monitor-Kontext auf die Maschine setzen (Prompt "(tm4c1294)")
    if (experiment.machine) {
      await mon.execute(`mach set "${experiment.machine}"`).catch(() => {});
    }
    // Renode-Version für die Simulations-Anzeige
    const ver = await mon.execute('version').catch(() => '');
    const v = /(\d+\.\d+\.\d+\S*)/.exec(ver);
    if (v) this.renodeVersion = v[1];
    this._connectLedBridge();
    this._broadcast(this._hello());
    this._broadcast(this._signalsMessage());
    await this._updateScopeProbes(true).catch((e) => console.error(`[control] Oszilloskop: ${e.message}`));
    this._startPolling();
  }

  detach() {
    this._stopPolling();
    this.scopeProbes = '';
    this._disconnectLedBridge();
    if (this.query) this.query.close();
    this.query = null;
    if (this.monitor) {
      this.monitor.removeAllListeners();
      this.monitor.on('error', () => {});
      this.monitor.close();
    }
    this.monitor = null;
    if (this.experiment) this._broadcast({ type: 'renode', state: 'stopped' });
    this.experiment = null;
    // Diagnosen des beendeten Laufs verwerfen, damit die Vorschau sie nicht mehr anzeigt
    this.diagnostics = [];
    this._broadcast({ type: 'diagReset' });
  }

  /**
   * Monitor-Befehl über die bestehende (persistente) Monitor-Verbindung ausführen.
   * Nie eine zweite Verbindung zum Monitor-Port öffnen: Renode bedient den Monitor nur
   * sequentiell mit Backlog 1 – eine zusätzliche Verbindung landet im Backlog und hängt
   * (connect ETIMEDOUT), solange diese Verbindung offen ist.
   */
  async runMonitor(cmd) {
    if (!this.attached || !this.monitor) throw new Error('Control bridge is not attached');
    return this.monitor.execute(cmd, { priority: true });
  }

  /**
   * Live-GDB-Status über die bestehende Monitor-Verbindung: connected = GDB-Client ist dran,
   * emulationStarted = die Simulation läuft (bei Idle: nach der ersten GDB-Verbindung per autostart).
   */
  async gdbState(port) {
    const connected = /true/i.test(await this.runMonitor(`machine IsGdbConnectedToServer ${port}`));
    const emulationStarted = /true/i.test(await this.runMonitor('emulation IsStarted'));
    return { connected, emulationStarted };
  }

  // ---- LEDs über die WebSocketBridge aus sim/models (Push statt Polling) ----------------
  _connectLedBridge() {
    const exp = this.experiment;
    if (!exp || !exp.ledBridge) return;
    const byIndex = new Map((exp.leds || []).filter((l) => l.bridge !== undefined).map((l) => [l.bridge, l.id]));
    if (!byIndex.size) return;

    const ws = new WebSocket(exp.ledBridge);
    this.ledSocket = ws;
    ws.on('open', () => console.log(`[control] LED bridge connected (${exp.ledBridge})`));
    ws.on('message', (data) => {
      const text = data.toString();
      const b = LED_LEVEL_RE.exec(text);
      if (b) {
        const id = byIndex.get(+b[1]);
        if (id === undefined) return;
        if (b[2] === '-') delete this.ledLevels[id];
        else this.ledLevels[id] = Math.min(1, +b[2] / 1000);
        this._broadcastLeds();
        return;
      }
      const m = LED_RE.exec(text);
      if (!m) return;
      const id = byIndex.get(+m[1]);
      if (id === undefined) return;
      const on = m[2] === '1';
      if (this.ledStates[id] !== on) {
        this.ledStates[id] = on;
        this._broadcastLeds();
      }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (this.ledSocket !== ws || !this.attached) return;
      this.ledRetry = setTimeout(() => this._connectLedBridge(), 500);
    });
  }

  _broadcastLeds() {
    this._broadcast({ type: 'leds', states: this.ledStates, levels: this.ledLevels });
  }

  _disconnectLedBridge() {
    clearTimeout(this.ledRetry);
    this.ledRetry = null;
    const ws = this.ledSocket;
    this.ledSocket = null;
    if (ws) ws.terminate();
  }

  // ---- Polling: OLED-Framebuffer und LEDs mit Renode-Pfad -------------------------------
  _startPolling() {
    this._stopPolling();
    this.pollTimer = setInterval(() => this._poll(), this.pollIntervalMs);
  }

  _stopPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  /**
   * Mehrere Monitor-Befehle in einem: "<status> BatchZ <Base64>" (TivaSysCtl). Jeder einzelne
   * Monitor-Befehl kostet Renode ~10 ms Rechenzeit – bei 10 Abfragen je Sekunde mit 4–12 Befehlen
   * fehlte das der Emulation. Liefert Map Befehl -> [Antworten] oder null (ohne Status-Modell).
   */
  async _prefetch(mon, cmds) {
    const exp = this.experiment;
    const cache = new Map();
    if (!exp.status || !cmds.length || this.batchUnsupported) return cache;
    let chunk = [];
    let size = 0;
    const chunks = [];
    for (const c of cmds) {
      const len = Buffer.byteLength(c) * 1.4 + 4;
      if (chunk.length && size + len > (this.query && this.query.connected ? 1 << 20 : BATCH_MAX_CHARS)) {
        chunks.push(chunk);
        chunk = [];
        size = 0;
      }
      chunk.push(c);
      size += len;
    }
    if (chunk.length) chunks.push(chunk);
    for (const list of chunks) {
      const b64 = Buffer.from(list.join('\n'), 'utf8').toString('base64');
      // Abfrage-Port (eine Zeile hin, eine zurück), sonst BatchZ über den Monitor: Antwort gzip+Base64,
      // weil Renodes Monitor jedes Zeichen einzeln in den Telnet-Socket schreibt
      let raw;
      if (this.query && this.query.connected) {
        const q = this.query;
        raw = await mon.runExclusive(() => q.request(b64)).catch(() => '');
      } else {
        raw = await mon.execute(`${exp.status.path} BatchZ "${b64}"`);
      }
      if (/does not provide a field, method or property BatchZ/.test(raw)) {
        this.batchUnsupported = true; // ältere TivaSysCtl.cs: einzeln weiter
        return cache;
      }
      const z = /Z:([A-Za-z0-9+/=]+)/.exec(raw);
      if (!z) continue;
      let out;
      try {
        out = zlib.gunzipSync(Buffer.from(z[1], 'base64')).toString('utf8');
      } catch {
        continue;
      }
      const parts = out.replace(/\r/g, '').split(`\n${BATCH_SEPARATOR}\n`);
      if (parts.length !== list.length) continue;
      list.forEach((c, i) => {
        if (/^ERR: /.test(parts[i])) return; // einzeln wiederholen (Monitor-Fehlermeldung wie gewohnt)
        if (!cache.has(c)) cache.set(c, []);
        cache.get(c).push(parts[i]);
      });
    }
    return cache;
  }

  /** Befehle, die die nächste Poll-Runde sicher stellt (in derselben Form wie im Poll-Code) */
  _pollCommands(simRound) {
    const exp = this.experiment;
    const cmds = [];
    for (const led of exp.leds || []) {
      if (led.path) cmds.push(`${led.path} State`);
      else if (led.port) cmds.push(`${led.port} PadLevel ${led.pin}`); // GPIO-Pin (z. B. Idle-Maschine ohne LED-Bridge)
    }
    if (exp.oled) cmds.push(`${exp.oled.path} GetFrameIfChanged`);
    if (exp.bcd) cmds.push(`${exp.bcd.path} GetState`);
    if (exp.cio) cmds.push(`${exp.cio.path} GetOutput`);
    if (this.wakePending && exp.status) cmds.push(`${exp.status.path} GetStatus`);
    if (exp.pendulum) cmds.push(`${exp.pendulum.path} GetFrame`, `${exp.pendulum.path} GetEvents`);
    if (this.scopeProbes) cmds.push(`${SCOPE_PATH} GetEvents`);
    for (const path of this._subscribedPaths()) cmds.push(`${path} GetEdges`);
    if (simRound) cmds.push(...this._simCommands());
    return cmds;
  }

  /** Befehle einer Runde der Simulations-Anzeige (_pollSim) */
  _simCommands() {
    const exp = this.experiment;
    const cmds = [];
    if (exp.status) {
      cmds.push(`${exp.status.path} GetStatus`, `${exp.status.path} GetCpuRegisters`, `${exp.status.path} GetCpuStats`);
      for (const d of this._uartDevices().devices) cmds.push(`sysbus.uart${d.uart} LineBaudRate`, `sysbus.uart${d.uart} FrameFormat`);
      for (const ws of this._watchers()) {
        if (ws.simMemory) {
          const a = this._memoryAddress(ws.simMemory.addr);
          if (Number.isFinite(a)) cmds.push(`${exp.status.path} ReadMemory 0x${a.toString(16)} ${ws.simMemory.count}`);
        }
        if (ws.simPeriph) cmds.push(...this._peekCommands(ws.simPeriph));
      }
    }
    return cmds;
  }

  /** Adresse einer Speicheranfrage, wenn ohne Monitor bekannt (hex oder Symbol schon aufgelöst) */
  _memoryAddress(addr) {
    if (typeof addr !== 'string') return addr;
    const s = addr.trim();
    if (/^(0x)?[0-9a-fA-F]{1,8}$/.test(s) && /^0x|^\d/.test(s)) return parseInt(s, 16);
    const a = this.symbols.get(s);
    return a === undefined || a === null ? NaN : a;
  }

  async _poll() {
    // Nicht aufstauen: nur pollen, wenn die letzte Runde fertig ist und keine UI-Befehle warten
    if (this.polling || !this.attached || this.monitor.busy) return;
    this.polling = true;
    const exp = this.experiment;
    try {
      const simRound = this.pollCount % 5 === 0 && this._watchers().length > 0;
      const mon = new PrefetchedMonitor(this.monitor, await this._prefetch(this.monitor, this._pollCommands(simRound)));
      let changed = false;
      for (const led of exp.leds || []) {
        if (led.path) {
          const out = await mon.execute(`${led.path} State`);
          const m = /\b(True|False)\b/i.exec(out);
          if (!m) continue;
          const on = m[1].toLowerCase() === 'true';
          if (this.ledStates[led.id] !== on) {
            this.ledStates[led.id] = on;
            changed = true;
          }
        } else if (led.port) {
          // GPIO-Pin direkt lesen (Idle-Maschine: dort gibt es keine LED-Bridge)
          const out = await mon.execute(`${led.port} PadLevel ${led.pin}`);
          // Renode answers in its number format, usually hex ("0x1") – parseInt(…, 10) would give 0
          const num = /0x[0-9a-f]+|\d+/i.exec(out);
          const n = num ? Number(num[0]) : NaN;
          if (Number.isNaN(n)) continue;
          const on = n === 1; // PadLevel: 0 = LOW, 1 = HIGH, 2 = open (not driven) – LED off
          if (this.ledStates[led.id] !== on) {
            this.ledStates[led.id] = on;
            changed = true;
          }
        }
      }
      if (changed) this._broadcastLeds();

      if (exp.oled) {
        const out = await mon.execute(`${exp.oled.path} GetFrameIfChanged`);
        const m = FB_RE.exec(out);
        if (m) {
          this.lastFrame = {
            type: 'fb',
            width: +m[1],
            height: +m[2],
            on: m[3] === '1',
            invert: m[4] === '1',
            data: m[5],
          };
          this._broadcast(this.lastFrame);
        }
      }

      if (exp.bcd) {
        const m = BCD_RE.exec(await mon.execute(`${exp.bcd.path} GetState`));
        if (m && (!this.lastBcd || this.lastBcd.digits !== m[1] || this.lastBcd.enable !== m[2] || this.lastBcd.data !== m[3])) {
          this.lastBcd = { type: 'bcd', digits: m[1], enable: m[2], data: m[3] };
          this._broadcast(this.lastBcd);
        }
      }

      if (exp.cio) {
        const m = CIO_RE.exec(await mon.execute(`${exp.cio.path} GetOutput`));
        if (m && m[1]) {
          const bytes = Buffer.from(m[1], 'base64');
          this.cioHistory = Buffer.concat([this.cioHistory, bytes]);
          if (this.cioHistory.length > CIO_HISTORY_BYTES) {
            this.cioHistory = this.cioHistory.subarray(this.cioHistory.length - CIO_HISTORY_BYTES);
          }
          this._broadcast({ type: 'cio', data: m[1] });
        }
      }

      if (this.wakePending && exp.status) {
        // Schritt über WFI: Hat die CPU inzwischen angehalten?
        const st = ST_RE.exec(await mon.execute(`${exp.status.path} GetStatus`));
        if (st) {
          this._applyCpuState(st[5]);
          if (!this.wakePending) this._pollSimSoon();
        }
      }

      if (exp.pendulum) {
        // Immer abfragen: Phase und LED-Zustand ändern sich laufend (Animation des Pendelstabs)
        const out = await mon.execute(`${exp.pendulum.path} GetFrame`);
        const m = PD_RE.exec(out);
        if (m) {
          this.lastPendulum = { type: 'pd', columns: +m[1], periodUs: +m[2], phase: +m[3], leds: +m[4], data: m[5] };
          this._broadcast(this.lastPendulum);
        }
        const evOut = await mon.execute(`${exp.pendulum.path} GetEvents`);
        const e = EV_RE.exec(evOut);
        if (e) {
          const ev = e[5]
            .split(';')
            .filter(Boolean)
            .map((x) => x.split(',').map(Number));
          this._broadcast({ type: 'pdev', now: [+e[1], +e[2], +e[3], +e[4]], ev, frozen: this.frozen });
        }
      }

      if (this.scopeProbes) {
        const m = SC_RE.exec(await mon.execute(`${SCOPE_PATH} GetEvents`));
        if (m) {
          const ev = m[4] ? m[4].split(/[;,]/).filter(Boolean).map(Number) : [];
          const msg = JSON.stringify({
            type: 'scope',
            now: +m[1],
            pins: m[2] ? m[2].split(',') : [],
            levels: m[3] ? m[3].split(',').map(Number) : [],
            ev,
            dropped: +m[5],
          });
          for (const ws of this.wss.clients) {
            if (ws.readyState === WebSocket.OPEN && ws.scopeSources && ws.scopeSources.length) ws.send(msg);
          }
        }
      }
      await this._pollSignals(mon);
      if (this.pollCount++ % 5 === 0 && this._watchers().length) await this._pollSim(mon);
    } catch (e) {
      if (this.attached) console.error(`[control] poll error: ${e.message}`);
    } finally {
      this.polling = false;
    }
  }

  /** Zustand der Simulation für die Anzeige (Firmware, CPU, Zeit, UART, Meldungen) */
  async _pollSim(mon) {
    const exp = this.experiment;
    if (!(mon instanceof PrefetchedMonitor)) mon = new PrefetchedMonitor(mon, await this._prefetch(mon, this._simCommands()));
    const sim = {
      type: 'sim',
      experiment: { id: exp.id, title: exp.title },
      // In der Idle-Maschine: Name der per GDB geladenen Datei anzeigen, falls bekannt
      firmware:
        this.firmware || (exp.id === 'idle' && this.gdbFirmwareName ? { name: this.gdbFirmwareName, viaGdb: true } : null),
      renode: { version: this.renodeVersion, startedAt: this.startedAt },
      warnings: this.warnings,
    };
    if (exp.status) {
      const m = ST_RE.exec(await mon.execute(`${exp.status.path} GetStatus`));
      if (m) {
        const now = Date.now();
        const virtualNs = Number(m[1]);
        let speed = null;
        if (this.simPrev && now > this.simPrev.wall) {
          speed = (virtualNs - this.simPrev.virtualNs) / 1e6 / (now - this.simPrev.wall);
        }
        this.simPrev = { wall: now, virtualNs };
        sim.time = { virtualNs, wallMs: now - this.startedAt, speed };
        sim.cpu = { state: m[5], halted: m[6] === '1', pc: `0x${m[8]}`, symbol: m[9] || null, sysclk: Number(m[4]) };
        sim.resets = { count: Number(m[2]), lastNs: Number(m[3]) };
        this._applyCpuState(m[5]);
        sim.stopped = this.stopped;
        sim.frozen = this.frozen;
      }
      const cr = CR_RE.exec(await mon.execute(`${exp.status.path} GetCpuRegisters`));
      if (cr) {
        sim.regs = cr[1].split(';').filter(Boolean).map((x) => {
          const [name, hex] = x.split('=');
          return { name, value: parseInt(hex, 16) };
        });
      }
      const cs = CS_RE.exec(await mon.execute(`${exp.status.path} GetCpuStats`));
      if (cs) sim.cpuStats = this._cpuStats(cs);
      if (this.stopped && exp.debug && sim.cpu) {
        // Die nächsten Befehle ab PC (Thumb-2: 2 oder 4 Bytes)
        const out = await mon.execute(`${exp.debug.cpu} DisassembleBlock ${sim.cpu.pc} 24`);
        sim.disasm = out
          .split(/\r?\n/)
          .map((l) => DIS_RE.exec(l.trim()))
          .filter(Boolean)
          .slice(0, 8)
          .map((d) => ({ addr: parseInt(d[1], 16), bytes: d[2], text: d[3].replace(/\s+/g, ' ').trim() }));
      }
    }
    // per UART device: setting of the firmware (UART of the chip) and of the device
    const { exp: uexp, devices: udevs } = this._uartDevices();
    if (udevs.length > 0) {
      const settings = this.terminalSettings(uexp) || {};
      sim.uarts = [];
      for (const d of udevs) {
        const baud = /([\d.]+)/.exec(await mon.execute(`sysbus.uart${d.uart} LineBaudRate`));
        const fmt = /"?([5-8][NOEMS][12])"?/.exec(await mon.execute(`sysbus.uart${d.uart} FrameFormat`));
        sim.uarts.push({ id: d.id, uart: d.uart, mcu: { baud: baud ? Number(baud[1]) : null, format: fmt ? fmt[1] : null }, device: settings[d.id] || null });
      }
    }
    this.lastSim = sim;
    for (const ws of this._watchers()) {
      const own = { ...sim };
      if (exp.status && ws.simMemory) own.memory = await this._readMemory(mon, ws.simMemory);
      if (exp.status && ws.simPeriph) own.periph = await this._peekModule(mon, ws.simPeriph);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(own));
    }
  }

  /**
   * Anteile Schlaf (WFI) / Interrupt-Routinen / Normalbetrieb, seit Start bzw. ResetCpuStats und im
   * letzten Abfrageabstand. Renode rechnet je Befehl 1/PerformanceInMips: Wachzeit = Befehle ×
   * Befehlszeit (genauer als die Zeitstempel der Hooks im 1-µs-Raster), Schlaf = Rest.
   */
  _cpuStats(m) {
    const raw = {
      ns: Number(m[1]),
      instr: Number(m[2]),
      isrInstr: Number(m[4]),
      isrCount: Number(m[5]),
      wakes: Number(m[6]),
      vectors: new Map(),
    };
    const sleeping = m[7] === '1';
    const depth = Number(m[8]);
    const nsPerInstr = 1000 / Number(m[9].replace(',', '.')) || 0;
    for (const e of m[10].split(',').filter(Boolean)) {
      const [v, rest] = e.split('=');
      const [count, instr] = rest.split('/').map(Number);
      raw.vectors.set(Number(v), { count, instr });
    }
    const shares = (cur, base) => {
      const ns = cur.ns - (base ? base.ns : 0);
      const instr = cur.instr - (base ? base.instr : 0);
      const isrInstr = cur.isrInstr - (base ? base.isrInstr : 0);
      const awakeNs = Math.min(ns, instr * nsPerInstr);
      const isrNs = Math.min(awakeNs, isrInstr * nsPerInstr);
      return {
        ns,
        instr,
        sleepNs: ns - awakeNs,
        isrNs,
        normalNs: awakeNs - isrNs,
        isrCount: cur.isrCount - (base ? base.isrCount : 0),
        wakes: cur.wakes - (base ? base.wakes : 0),
      };
    };
    // Abfrageabstand: nur wenn derselbe Zählraum (kein Reset/Neustart dazwischen)
    const prev = this.cpuStatsPrev && this.cpuStatsPrev.ns <= raw.ns && this.cpuStatsPrev.instr <= raw.instr ? this.cpuStatsPrev : null;
    const recent = prev && raw.ns > prev.ns ? shares(raw, prev) : null;
    this.cpuStatsPrev = raw;
    const vectors = [...raw.vectors.entries()].map(([v, x]) => ({
      vector: v,
      name: this.registers.vectors[v] || `Vektor ${v}`,
      count: x.count,
      instr: x.instr,
      ns: x.instr * nsPerInstr,
    }));
    return { total: shares(raw, null), recent, vectors, sleeping, isrDepth: depth, nsPerInstr };
  }

  /** Speicher ab Adresse oder Symbol (Flash/SRAM) */
  async _readMemory(mon, { addr, count }) {
    const exp = this.experiment;
    let a = addr;
    let symbol = null;
    if (typeof addr === 'string') {
      const s = addr.trim();
      if (/^(0x)?[0-9a-fA-F]{1,8}$/.test(s) && /^0x|^\d/.test(s)) {
        a = parseInt(s, 16);
      } else if (SYMBOL_RE.test(s)) {
        symbol = s;
        if (!this.symbols.has(s)) {
          const out = await mon.execute(`sysbus GetSymbolAddress "${s}"`);
          const m = /0x([0-9a-fA-F]+)/.exec(out);
          this.symbols.set(s, m ? parseInt(m[1], 16) : null);
        }
        a = this.symbols.get(s);
        if (a === null) return { request: s, error: `Symbol "${s}" not found in the ELF file` };
      } else {
        return { request: s, error: 'Enter an address (hex, e.g. 0x20000000) or a symbol name' };
      }
    }
    if (!Number.isFinite(a)) return { request: String(addr), error: 'Invalid address' };
    const out = await mon.execute(`${exp.status.path} ReadMemory 0x${a.toString(16)} ${count}`);
    const m = MEM_RE.exec(out);
    if (!m) return { request: String(addr), error: 'No response' };
    if (m[3]) return { request: String(addr), error: m[3].trim() };
    return { request: String(addr), symbol, addr: parseInt(m[1], 16), data: m[2] };
  }

  /** Peripherie-Register eines Moduls ohne Nebenwirkung lesen */
  /** PeekRegisters-Befehle für ein Modul (in Stücken, damit eine Monitor-Zeile nicht zu lang wird) */
  _peekCommands(module) {
    const regs = this.registers.byModule[module] || [];
    const addrs = [...new Set(regs.map((r) => r.addr))];
    const cmds = [];
    for (let i = 0; i < addrs.length; i += 64) {
      const list = addrs.slice(i, i + 64).map((x) => x.toString(16).toUpperCase().padStart(8, '0'));
      cmds.push(`${this.experiment.status.path} PeekRegisters "${list.join(',')}"`);
    }
    return cmds;
  }

  async _peekModule(mon, module) {
    const regs = this.registers.byModule[module] || [];
    const values = {};
    for (const cmd of this._peekCommands(module)) {
      const m = PR_RE.exec(await mon.execute(cmd));
      if (!m) continue;
      for (const x of m[1].split(';').filter(Boolean)) {
        const [ad, v] = x.split('=');
        values[parseInt(ad, 16)] = v === '-' ? null : parseInt(v, 16);
      }
    }
    return {
      module,
      regs: regs.map((r) => ({ name: r.name, addr: r.addr, value: values[r.addr] === undefined ? null : values[r.addr] })),
      noClock: regs.length > 0 && regs.every((r) => values[r.addr] === null),
    };
  }

  /** Flanken der abonnierten Leitungen abholen und an die Abonnenten verteilen */
  async _pollSignals(mon) {
    let infoChanged = false;
    for (const path of this._subscribedPaths()) {
      const out = await mon.execute(`${path} GetEdges`);
      const discard = this.freshPaths.delete(path);
      for (const m of out.matchAll(SE_RE)) {
        const name = m[1];
        const baud = Number(m[4]);
        const format = m[5];
        const old = this.signalInfo[name];
        if (!old || old.baud !== baud || old.format !== format) {
          this.signalInfo[name] = { baud, format };
          infoChanged = true;
        }
        const msg = { type: 'edges', name, now: Number(m[2]), level: Number(m[3]), edges: [] };
        if (!discard) {
          let t = 0;
          m[7].split(';').forEach((x, i) => {
            if (!x) return;
            const [d, l] = x.split(',');
            t = i === 0 ? Number(d) : t + Number(d);
            msg.edges.push([t, Number(l)]);
          });
          if (+m[6] > 0) msg.lost = +m[6];
        }
        const data = JSON.stringify(msg);
        for (const ws of this.wss.clients) {
          if (ws.readyState === WebSocket.OPEN && ws.signals && ws.signals.has(name)) ws.send(data);
        }
      }
    }
    if (infoChanged) {
      const data = JSON.stringify(this._signalsMessage());
      for (const ws of this.wss.clients) {
        if (ws.readyState === WebSocket.OPEN && ws.signals && ws.signals.size) ws.send(data);
      }
    }
  }

  /** Number of connected browsers (control WebSocket) */
  get clientCount() {
    return [...this.wss.clients].filter((ws) => ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING).length;
  }

  _clientCountChanged() {
    if (typeof this.onClientCount === 'function') {
      try {
        this.onClientCount(this.clientCount);
      } catch { /* only a notification */ }
    }
  }

  close() {
    this.detach();
    this.wss.close();
  }
}

module.exports = { ControlBridge };
