'use strict';

const { spawn, spawnSync } = require('child_process');
const VAR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const VAR_VALUE_RE = /^(\d+|"[5-8][NOEMS][12]")$/;

/** Variables of the .resc (e.g. [["uart0Baud", "9600"], ["uart0Format", '"7N1"']]), checked */
function rescVars(vars) {
  return (vars || []).filter(([k, v]) => VAR_NAME_RE.test(k) && VAR_VALUE_RE.test(String(v)));
}
const { EventEmitter } = require('events');
const net = require('net');
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const { MonitorClient } = require('./monitorClient');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Übersetzungsreihenfolge beim Vorab-Laden: wie tm4c1294.resc (UartLine vor TivaUART, UartHostTerminal
// danach), dann die übrigen Modelle alphabetisch
const BASE_MODELS = [
  'TivaSysCtl.cs',
  'TivaGPIOPort.cs',
  'TivaTimer.cs',
  'TivaADC.cs',
  'UartLine.cs',
  'TivaUART.cs',
  'UartHostTerminal.cs',
  'TivaI2C.cs',
  'WebSocketBridge.cs',
  'Oscilloscope.cs',
];

const LOAD_ERROR_RE = /There was an error executing command|Unhandled exception|Exception has been thrown/;

/**
 * Verwaltet genau einen Renode-Child-Prozess (headless).
 *
 * Dauerbetrieb (Standard, RENODE_PERSISTENT=0 schaltet ihn ab): Renode startet einmal, übersetzt alle
 * C#-Modelle aus sim/models (~6 s) und bleibt laufen. Ein Versuch wird über den Monitor geladen:
 * `Clear` (Maschine und Emulation zurücksetzen), Variablen setzen, `include @<versuch>.resc` (~0,3 s statt ~10 s).
 * Renode überspringt bereits übersetzte .cs-Dateien ("has already been compiled"); geänderte
 * Modelldateien erkennt load() am Änderungsdatum und startet Renode dann neu. Schlägt das Laden fehl,
 * wird Renode einmal neu gestartet und das Laden wiederholt.
 */
class RenodeManager extends EventEmitter {
  constructor({ bin, headlessFlag, monitorPort, queryPort, cwd, persistent = true, host = '127.0.0.1', loadTimeoutMs = 120000, gdbPort = 0, uartPort = 0, idleReplPath = null }) {
    super();
    this.bin = bin;
    this.headlessFlag = headlessFlag;
    this.monitorPort = monitorPort;
    this.queryPort = queryPort;
    this.gdbPort = gdbPort; // TCP port of the GDB server (machine StartGdbServer), 0 = off
    this.uartPort = uartPort; // TCP port of UartHostTerminal.ServeTcp (PC terminal), 0 = off
    this.idleReplPath = idleReplPath; // .repl extension of the idle machine (adds the UART0 host terminal)
    this.gdbListening = false; // set after start: is anything listening on gdbPort?
    this.cwd = cwd;
    this.persistent = persistent;
    this.host = host;
    this.loadTimeoutMs = loadTimeoutMs;
    this.child = null;
    this.experimentId = null;
    this.machine = null; // geladene Maschine (Dauerbetrieb)
    this.logTail = [];
    this.booting = null; // Promise eines laufenden Vorab-Ladens
    this.modelStamp = ''; // Stand der übersetzten Modelldateien ('' = nicht bereit)
  }

  get running() {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** true, solange eine Maschine geladen ist (Dauerbetrieb) bzw. der Prozess läuft (sonst) */
  get loaded() {
    return this.running && (!this.persistent || !!this.machine);
  }

  _log(stream, line) {
    // ein Ereignis je Zeile (auch Stackframes): log(line, stream)
    this.emit('log', line, stream);
    const msg = `[renode${stream === 'stderr' ? ':err' : ''}] ${line}`;
    if (stream === 'stderr') console.error(msg);
    else console.log(msg);
    // .NET-Stackframes nur auf die Konsole: Sie verdrängen sonst die eigentliche
    // Fehlermeldung (z.B. "Address already in use") aus dem Log-Ausschnitt fürs Frontend.
    if (/^\s+at |^\s*--- End of /.test(line)) return;
    this.logTail.push(line);
    if (this.logTail.length > 80) this.logTail.shift();
  }

  _spawn(execute, experimentId) {
    const args = [this.headlessFlag, '--port', String(this.monitorPort)];
    if (execute) args.push('-e', execute);
    console.log(`[renode] spawn: ${this.bin} ${args.map((a) => JSON.stringify(a)).join(' ')}`);

    const child = spawn(this.bin, args, {
      cwd: this.cwd,
      // stdin offen halten: Renode beendet sich sonst unter Umständen (siehe docs/TOOLCHAIN.md)
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true, // eigene Prozessgruppe -> komplette Gruppe kann gekillt werden
      env: { ...process.env, TERM: 'dumb' },
    });
    this.child = child;
    this.experimentId = experimentId;

    readline.createInterface({ input: child.stdout }).on('line', (l) => this._log('stdout', l));
    readline.createInterface({ input: child.stderr }).on('line', (l) => this._log('stderr', l));

    child.once('error', (e) => this._log('stderr', `spawn error: ${e.message}`));
    child.once('exit', (code, signal) => {
      console.log(`[renode] terminated (code=${code}, signal=${signal})`);
      const expId = this.experimentId;
      if (this.child === child) {
        this.child = null;
        this.experimentId = null;
        this.machine = null;
        this.modelStamp = '';
        this.gdbListening = false;
      }
      this.emit('exit', { code, signal, experimentId: expId });
    });
    return child;
  }

  async _assertSpawned() {
    // Kurz warten, um Sofort-Abstürze (z.B. Binary nicht gefunden) zu erkennen
    await sleep(200);
    if (!this.running) {
      throw new Error(`Renode could not be started:\n${this.logTail.join('\n')}`);
    }
  }

  /** Änderungsdaten aller Modelldateien (geändertes Modell -> Renode neu starten) */
  _models() {
    const dir = path.join(this.cwd, 'models');
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.cs'));
    } catch {
      /* kein models/ */
    }
    const rest = files.filter((f) => !BASE_MODELS.includes(f)).sort();
    const order = [...BASE_MODELS.filter((f) => files.includes(f)), ...rest];
    const stamp = order.map((f) => `${f}:${fs.statSync(path.join(dir, f)).mtimeMs}`).join('|');
    return { order, stamp };
  }

  async _monitor(timeoutMs) {
    const mon = new MonitorClient({ host: this.host, port: this.monitorPort, commandTimeoutMs: timeoutMs });
    mon.on('error', () => {});
    await mon.connect(timeoutMs, () => this.running);
    return mon;
  }

  async _run(mon, cmd) {
    const out = await mon.execute(cmd);
    if (LOAD_ERROR_RE.test(out)) throw new Error(`Renode: ${cmd}\n${out}`);
    return out;
  }

  /**
   * Dauerbetrieb: Renode starten (falls nötig) und alle Modelle übersetzen. Mehrfachaufruf wartet auf
   * dasselbe Vorab-Laden. Wird beim Start des Backends aufgerufen, damit schon der erste Upload schnell ist.
   */
  boot() {
    if (!this.persistent) {
      // No permanent process: spawn the idle instance (only purpose: GDB server on gdbPort)
      if (this.gdbPort <= 0) return Promise.resolve();
      if (this.booting) return this.booting;
      if (!this.running) this.booting = this._spawnIdle().finally(() => { this.booting = null; });
      return this.booting || Promise.resolve();
    }
    if (this.booting) return this.booting;
    const { stamp } = this._models();
    if (this.running && this.modelStamp === stamp) return Promise.resolve();
    if (this.running && this.modelStamp) console.log('[renode] model files changed – restarting Renode');
    this.booting = this._boot().finally(() => {
      this.booting = null;
    });
    return this.booting;
  }

  async _boot() {
    await this.kill();
    const t0 = Date.now();
    const { order, stamp } = this._models();
    this.logTail = [];
    this._spawn(null, null);
    await this._assertSpawned();
    const mon = await this._monitor(this.loadTimeoutMs);
    try {
      for (const f of order) await this._run(mon, `include @models/${f}`);
      if (this.gdbPort > 0) {
        // Idle machine: only so the GDB server can listen before the first experiment starts
        try {
          await this._loadIdle(mon);
        } catch (e) {
          this.machine = null;
          console.error(`[renode] idle machine / GDB server failed: ${e.message.split('\n')[0]}`);
        }
      }
    } finally {
      mon.close();
    }
    this.modelStamp = stamp;
    console.log(`[renode] ready: ${order.length} models compiled in ${Date.now() - t0} ms`);
    this.emit('spawned', { experimentId: null });
  }

  /**
   * Startet einen Versuch.
   * vars = [[name, value], …]: variables of the .resc set before "include" (UART devices:
   * $uartNBaud, $uartNFormat, $uartNPort – docs/UART_DATAFLOW.md),
   * schon vor dem Start der Emulation gesetzt, damit die ersten Zeichen richtig ankommen.
   * machine: Name der Maschine im .resc (nur zur Anzeige im Log)
   */
  async start(experimentId, rescPath, elfPath, vars = [], machine = 'tm4c1294') {
    if (!this.persistent) return this._startProcess(experimentId, rescPath, elfPath, vars);
    try {
      await this._load(experimentId, rescPath, elfPath, vars, machine);
    } catch (e) {
      console.error(`[renode] loading failed (${e.message.split('\n')[0]}) – restarting Renode`);
      await this.kill();
      await this._load(experimentId, rescPath, elfPath, vars, machine);
    }
  }

  async _load(experimentId, rescPath, elfPath, vars, machine) {
    await this.boot();
    const t0 = Date.now();
    const mon = await this._monitor(this.loadTimeoutMs);
    try {
      if (this.machine) {
        // "Clear" statt "mach rem": setzt auch die Emulation zurück. Nach "mach rem" liefe die
        // virtuelle Zeit der neuen Maschine ab dem Stand der alten weiter, und das "start" am Ende
        // der .resc würde ignoriert ("Emulation is already started"). Übersetzte Modelle bleiben.
        await this._run(mon, 'Clear');
        this.machine = null;
      }
      this.logTail = [];
      await this._run(mon, `$elf=@${elfPath}`);
      if (this.queryPort) await this._run(mon, `$queryPort=${this.queryPort}`);
      for (const [k, v] of rescVars(vars)) await this._run(mon, `$${k}=${v}`);
      this.machine = machine;
      this.experimentId = experimentId;
      await this._run(mon, `include @${rescPath}`);
      // GDB server of the simulation, e.g. "target remote localhost:3030" in GDB.
      // Removed with the machine on "Clear", so the port is free again for the next experiment.
      await this._startGdbServer(mon);
    } finally {
      mon.close();
    }
    console.log(`[renode] experiment "${experimentId}" loaded in ${Date.now() - t0} ms`);
  }

  /** Ohne Dauerbetrieb: eigener Renode-Prozess je Versuch (bisheriges Verhalten) */
  async _startProcess(experimentId, rescPath, elfPath, vars) {
    await this.kill();
    this.logTail = [];
    const gdb = this.gdbPort > 0 ? `; machine StartGdbServer ${this.gdbPort}` : '';
    const execute = `$elf=@${elfPath}; ${this.queryPort ? `$queryPort=${this.queryPort}; ` : ''}${rescVars(vars).map(([k, v]) => `$${k}=${v}; `).join('')}s @${rescPath}${gdb}`;
    this._spawn(execute, experimentId);
    await this._assertSpawned();
    await this._probeGdbPort('', this.loadTimeoutMs); // the -e string compiles the models first
    this.emit('spawned', { experimentId });
  }

  /** Starts the GDB server of the current machine and verifies that the port really listens. */
  async _startGdbServer(mon) {
    if (this.gdbPort <= 0) return;
    const out = await this._run(mon, `machine StartGdbServer ${this.gdbPort}`);
    if (out) console.log(`[renode] StartGdbServer replied: ${out}`);
    await this._probeGdbPort(out);
  }

  /**
   * Checks that something listens on gdbPort. A monitor error not matching LOAD_ERROR_RE would
   * otherwise go unnoticed, and GDB would only see "Target disconnected".
   */
  async _probeGdbPort(startOut = '', timeoutMs = 15000) {
    if (this.gdbPort <= 0) return;
    this.gdbListening = await waitForPortBusy(this.gdbPort, timeoutMs);
    console.log(this.gdbListening
      ? `[renode] GDB server on port ${this.gdbPort}`
      : `[renode] ERROR: nothing listens on port ${this.gdbPort} – GDB cannot connect${startOut ? ` (StartGdbServer replied: ${startOut})` : ''}`);
  }

  /**
   * Idle machine (persistent mode): machine without firmware and without experiment peripherals,
   * only so that the GDB server can listen ("machine StartGdbServer" needs a CPU). The emulation is
   * NOT started – the first GDB connection starts it (autostartEmulation), so a bare
   * "target remote localhost:3030" already runs the simulation.
   */
  async _loadIdle(mon) {
    await this._run(mon, 'mach create "tm4c1294"');
    await this._run(mon, 'machine LoadPlatformDescription @platforms/tm4c1294ncpdt.repl');
    if (this.idleReplPath) await this._run(mon, `machine LoadPlatformDescription @${this.idleReplPath}`);
    await this._run(mon, 'logLevel 2');
    if (this.uartPort) {
      // PC-Terminals in der Idle-Maschine: uartN serviert den Port uartPort + N (uart0 wie beim
      // Versuch auf uartPort). Die Webkonsole verbindet sich mit dem UART des gewählten Versuchs,
      // damit das UART-Monitor die Ein-/Ausgabe einer per GDB geladenen Firmware auf dem richtigen
      // UART zeigt.
      for (let n = 0; n < 8; n++) {
        try {
          // Das Terminal heißt im idle.repl "hostN" (lokale Name unter uartN) -> sysbus.uartN.hostN
          await this._run(mon, `sysbus.uart${n}.host${n} ServeTcp ${this.uartPort + n}`);
        } catch (e) {
          console.error(`[renode] ServeTcp on port ${this.uartPort + n} failed (${e.message.split('\n')[0]}) – UART${n} terminal stays disconnected in idle`);
        }
      }
    }
    if (this.queryPort) {
      // Abfrage-Port wie beim Versuch, damit die Simulations-Anzeige schnell pollt. Bei belegtem
      // Port nur warnen und weiter: dann geht die Abfrage über den Monitor (langsamer).
      try {
        await this._run(mon, `$queryPort=${this.queryPort}`);
        await this._run(mon, 'sysbus.sysctl ServeQueries $queryPort');
      } catch (e) {
        console.error(`[renode] ServeQueries on port ${this.queryPort} failed (${e.message.split('\n')[0]}) – queries go over the monitor`);
      }
    }
    this.machine = 'tm4c1294';
    this.experimentId = null;
    await this._startGdbServer(mon);
  }

  /** Restores the idle state: GDB server reachable even without a running experiment. */
  async _ensureIdle() {
    if (this.gdbPort <= 0) return;
    if (!this.persistent) {
      if (!this.running) await this._spawnIdle();
      return;
    }
    if (!this.running) {
      await this.boot();
      return;
    }
    if (this.machine) return;
    const mon = await this._monitor(10000);
    try {
      await this._loadIdle(mon);
    } finally {
      mon.close();
    }
  }

  /** Idle instance without persistent mode: own Renode process that only runs the GDB server. */
  async _spawnIdle() {
    const { order } = this._models();
    const models = order.map((f) => `include @models/${f}`).join('; ');
    const query = this.queryPort ? `$queryPort=${this.queryPort}; sysbus.sysctl ServeQueries $queryPort; ` : '';
    // Wie _loadIdle: Terminal an jedem UART (idle.repl legt host0..host7 an), uartN auf Port uartPort+N
    const uart = this.uartPort
      ? `${this.idleReplPath ? `machine LoadPlatformDescription @${this.idleReplPath}; ` : ''}${Array.from({ length: 8 }, (_, n) => `sysbus.uart${n}.host${n} ServeTcp ${this.uartPort + n}`).join('; ')}; `
      : '';
    const execute = `${models}; mach create "tm4c1294"; machine LoadPlatformDescription @platforms/tm4c1294ncpdt.repl; ${uart}logLevel 2; ${query}machine StartGdbServer ${this.gdbPort}`;
    this._spawn(execute, null);
    await this._assertSpawned();
    this.machine = 'tm4c1294';
    await this._probeGdbPort('', this.loadTimeoutMs); // model compilation runs first
    this.emit('spawned', { experimentId: null });
  }

  /** Runs a single monitor command, also without a loaded experiment (e.g. MCU reset after GDB "load"). */
  async runMonitor(cmd, timeoutMs = 10000) {
    const mon = await this._monitor(timeoutMs);
    try {
      return await this._run(mon, cmd);
    } finally {
      mon.close();
    }
  }

  /**
   * Live state of the GDB server / idle emulation, queried over the monitor (best effort):
   * connected = a GDB client is attached right now; emulationStarted = the simulation runs.
   * In the idle state emulationStarted becomes true when the first GDB connection starts the
   * emulation (autostartEmulation) – that is how "a GDB connection starts the simulation" is
   * visible from the web console.
   */
  async gdbState() {
    const state = { listening: this.gdbListening, connected: null, emulationStarted: null };
    if (this.gdbPort <= 0 || !this.running) return state;
    try {
      state.connected = /true/i.test(await this.runMonitor(`machine IsGdbConnectedToServer ${this.gdbPort}`, 3000));
    } catch { /* monitor busy or unreachable */ }
    try {
      state.emulationStarted = /true/i.test(await this.runMonitor('emulation IsStarted', 3000));
    } catch { /* monitor busy or unreachable */ }
    return state;
  }

  /**
   * Stoppt den Versuch. Dauerbetrieb: nur die Maschine entfernen (Renode läuft weiter und gibt dabei die
   * Ports der Modelle frei); sonst Prozess beenden.
   * restoreIdle=true (Standard) stellt danach den Idle-Zustand wieder her: Maschine ohne Firmware,
   * damit der GDB-Server auf gdbPort weiter lauscht. Beim Start eines neuen Versuchs
   * (restoreIdle=false) wird die Maschine ohnehin per "Clear" entfernt.
   */
  async stop({ restoreIdle = true } = {}) {
    if (!this.persistent) {
      await this.kill();
    } else {
      if (this.booting) await this.booting.catch(() => {});
      if (this.running && this.machine) {
        try {
          const mon = await this._monitor(10000);
          try {
            await this._run(mon, 'Clear');
          } finally {
            mon.close();
          }
          this.machine = null;
        } catch (e) {
          console.error(`[renode] removing the machine failed (${e.message}) – stopping Renode`);
          await this.kill();
        }
      }
      this.experimentId = null;
      this.gdbListening = false;
    }
    if (restoreIdle) {
      try {
        await this._ensureIdle();
      } catch (e) {
        console.error(`[renode] restoring the idle machine failed: ${e.message.split('\n')[0]}`);
      }
    }
  }

  /** Renode-Prozess beenden (auch verwaiste Instanzen) */
  async kill() {
    const child = this.child;
    if (child && this.running) {
      const exited = new Promise((r) => child.once('exit', r));
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      const ok = await Promise.race([exited.then(() => true), sleep(4000).then(() => false)]);
      if (!ok) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
        await Promise.race([exited, sleep(2000)]);
      }
    }
    this.child = null;
    this.experimentId = null;
    this.machine = null;
    this.modelStamp = '';
    this.gdbListening = false;

    // Verwaiste Instanzen (z.B. nach Server-Neustart) beseitigen: pkill renode
    // portable Version: Prozessname "renode"; Mono/.NET-Varianten: Renode.exe / Renode.dll
    for (const args of [['-x', 'renode'], ['-f', 'Renode\\.(exe|dll)']]) {
      try {
        spawnSync('pkill', args, { stdio: 'ignore' });
      } catch {
        /* pkill nicht vorhanden */
      }
    }
    // Ports freigeben lassen
    await sleep(300);
  }
}

/** true, wenn auf 127.0.0.1:<port> gerade niemand lauscht. */
function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/**
 * true, wenn innerhalb von timeoutMs auf <port> ein Server zu lauschen beginnt
 * (der Bind-Test schlägt dann fehl). Ohne side effects am Server: es wird nur versucht,
 * den Port selbst zu binden, nicht verbunden.
 */
async function waitForPortBusy(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (!(await portFree(port))) return true;
    await sleep(150);
  } while (Date.now() < deadline);
  return false;
}

/**
 * Prüft vor dem Renode-Start, ob die von Renode geöffneten Ports frei sind.
 * Renode selbst bricht bei einem belegten Port (z.B. LED-Bridge 9000) mit einer
 * unbehandelten SocketException ab – mit über 100 Zeilen Stacktrace und ohne klaren Hinweis.
 * @param {{port:number, name:string}[]} ports
 */
async function assertPortsFree(ports, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const busy = [];
    for (const p of ports) if (!(await portFree(p.port))) busy.push(p);
    if (!busy.length) return;
    if (Date.now() >= deadline) {
      const list = busy.map((p) => `${p.port} (${p.name})`).join(', ');
      throw new Error(
        `Port ${list} is already in use. Is another Renode instance still running ` +
          `(e.g. ucsim/visualizer), or another service on this port? ` +
          `Check with: ss -ltnp | grep -E ':(${busy.map((p) => p.port).join('|')})\\b'`,
      );
    }
    await sleep(250); // Ports eines eben beendeten Renode werden evtl. noch freigegeben
  }
}

module.exports = { RenodeManager, assertPortsFree };
