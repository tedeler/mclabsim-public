'use strict';
/**
 * IDE of the web console: OpenVSCode Server as a child process (docs/IDE.md).
 *
 *  - listens only on 127.0.0.1:IDE_PORT and is reachable through this backend under /ide/
 *    (HTTP and WebSocket, see proxy()), so it shares the address and port of the web console
 *  - workspace = WORKSPACE_DIR with one sub-folder per project (folder with a Makefile)
 *  - writes the workspace files .vscode/{tasks,launch,settings}.json and .clangd. They carry the line
 *    MANAGED_MARK: as long as it is there they are updated by newer versions; whoever deletes the line
 *    keeps their own version
 *  - restarts the IDE if it ends unexpectedly
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const httpProxy = require('http-proxy');
const archiver = require('archiver');

const MANAGED_VERSION = 2;
// Settings of the browser side ("application" scope) – see serveWorkbench() and ide/patch-product.js
let BROWSER_DEFAULTS = {};
const MANAGED_MARK = '// renode4mc-managed';
const PROJECT_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const BUILD_OUTPUT = /\.(elf|out|map|o|d)$/i;
const FIRST_PROJECT = 'my_first_project';
// Optimisation lines of the template up to v0.0x (see migrateOptimisation)
const OLD_OPT_LINES = '# -Og: optimised, but every line can still be stepped through in the debugger\nOPT  = -Og\n';
// Compiler messages -> red marks in the editor and the Problems view. ("$gcc" exists only with
// Microsoft's C/C++ extension, which is not on Open VSX.) r4mc prints absolute file names.
const GCC_MATCHER = {
  owner: 'gcc',
  source: 'gcc',
  fileLocation: 'absolute',
  pattern: {
    regexp: '^(/.*?):(\\d+):(\\d+):\\s+(?:fatal\\s+)?(warning|error):\\s+(.*)$',
    file: 1,
    line: 2,
    column: 3,
    severity: 4,
    message: 5,
  },
};

function which(bin) {
  if (bin.includes('/')) return fs.existsSync(bin) ? bin : null;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const f = path.join(dir, bin);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return f;
    } catch {
      /* next */
    }
  }
  return null;
}

class Ide {
  constructor(cfg) {
    this.cfg = cfg;
    this.bin = which(cfg.ideBin);
    this.extensionsDir = cfg.ideExtensionsDir || path.join(cfg.ideDataDir, 'extensions');
    this.proc = null;
    this.ready = false;
    this.stopping = false;
    this.restarts = 0;
    this.proxyServer = httpProxy.createProxyServer({
      target: `http://127.0.0.1:${cfg.idePort}`,
      ws: true,
      xfwd: true,
    });
    this.proxyServer.on('error', (err, req, res) => {
      if (res && typeof res.writeHead === 'function' && !res.headersSent) {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '2' });
        res.end(STARTING_PAGE);
      } else if (res && typeof res.destroy === 'function') {
        res.destroy(); // WebSocket: the IDE reconnects by itself
      }
    });
  }

  get available() {
    return !!this.bin;
  }

  get svdAvailable() {
    return fs.existsSync(this.cfg.svdPath);
  }

  // ---------------------------------------------------------------------------------------------
  // Workspace
  // ---------------------------------------------------------------------------------------------

  /** Workspace folder, managed files and – if there is no project yet – the first project */
  prepareWorkspace() {
    const ws = this.cfg.workspaceDir;
    fs.mkdirSync(path.join(ws, '.vscode'), { recursive: true });
    const files = {
      '.vscode/tasks.json': this.tasksJson(),
      '.vscode/launch.json': this.launchJson(),
      '.vscode/settings.json': this.settingsJson(),
      '.clangd': this.clangd(),
    };
    for (const [rel, content] of Object.entries(files)) writeManaged(path.join(ws, rel), content);
    this.migrateOptimisation();
    if (!this.projects().length) {
      try {
        this.createProject(FIRST_PROJECT);
      } catch (e) {
        console.error(`[ide] creating the first project failed: ${e.message}`);
      }
    }
  }

  /**
   * Projects from an older template were built with -Og (the debugger jumps between lines, the
   * Disassembly view does not follow the C code). Switch them to -O0 – but only if the two lines of
   * the old template are still unchanged, so a choice of one's own is kept.
   */
  migrateOptimisation() {
    const template = fs.readFileSync(path.join(this.cfg.ideAssetsDir, 'template', 'Makefile'), 'utf8');
    const block = /^# -O0:[^\n]*\n(?:#[^\n]*\n)*OPT  = -O0\n/m.exec(template);
    if (!block) return;
    for (const p of this.projects()) {
      const file = path.join(this.cfg.workspaceDir, p.name, 'Makefile');
      try {
        const text = fs.readFileSync(file, 'utf8');
        if (!text.includes(OLD_OPT_LINES)) continue;
        fs.writeFileSync(file, text.replace(OLD_OPT_LINES, block[0]));
        console.log(`[ide] ${p.name}/Makefile: optimisation -Og -> -O0 (template of an older version)`);
      } catch {
        /* no Makefile or not writable */
      }
    }
  }

  /** Projects: direct sub-folders (buildable = with a Makefile), most recently changed first */
  projects() {
    const ws = this.cfg.workspaceDir;
    let entries = [];
    try {
      entries = fs.readdirSync(ws, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      // also folders without a Makefile: a deleted Makefile must not make the project vanish (it can
      // be restored from the history); "buildable" says whether Build & load can work
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && PROJECT_NAME.test(d.name))
      .map((d) => {
        const dir = path.join(ws, d.name);
        let mtime = 0;
        for (const f of fs.readdirSync(dir)) {
          if (BUILD_OUTPUT.test(f)) continue;
          try {
            mtime = Math.max(mtime, fs.statSync(path.join(dir, f)).mtimeMs);
          } catch {
            /* removed meanwhile */
          }
        }
        return { name: d.name, mtime: Math.round(mtime), buildable: fs.existsSync(path.join(dir, 'Makefile')) };
      })
      .sort((a, b) => b.mtime - a.mtime);
  }

  projectDir(name) {
    if (!PROJECT_NAME.test(name || '')) throw Object.assign(new Error('Invalid project name'), { status: 400 });
    return path.join(this.cfg.workspaceDir, name);
  }

  /** New project from the template (webconsole/ide/template) */
  createProject(name) {
    if (!PROJECT_NAME.test(name || '')) {
      throw Object.assign(
        new Error('Name: letters, digits, "_" and "-", starting with a letter, at most 40 characters'),
        { status: 400 },
      );
    }
    const dir = this.projectDir(name);
    if (fs.existsSync(dir)) throw Object.assign(new Error(`"${name}" already exists`), { status: 409 });
    fs.cpSync(path.join(this.cfg.ideAssetsDir, 'template'), dir, { recursive: true });
    return { name, dir };
  }

  /**
   * ZIP download: one project (name) or the whole workspace (name = null), without build results
   * and without the internal folder .debug
   */
  zip(res, name) {
    const root = name ? this.projectDir(name) : this.cfg.workspaceDir;
    if (!fs.existsSync(root)) throw Object.assign(new Error(`Unknown project: ${name}`), { status: 404 });
    const stamp = new Date().toISOString().slice(0, 10);
    const file = `${name || 'renode4mc-projects'}-${stamp}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
    const zip = archiver('zip', { zlib: { level: 6 } });
    zip.on('warning', (e) => console.error(`[ide] zip: ${e.message}`));
    zip.on('error', (e) => {
      console.error(`[ide] zip: ${e.message}`);
      res.destroy(e);
    });
    zip.pipe(res);
    zip.glob('**/*', {
      cwd: root,
      dot: true,
      ignore: ['.debug/**', '**/*.elf', '**/*.out', '**/*.map', '**/*.o', '**/*.d', '**/.git/**'],
    }, { prefix: name || 'renode4mc-projects' });
    return zip.finalize();
  }

  // ---------------------------------------------------------------------------------------------
  // Process
  // ---------------------------------------------------------------------------------------------

  start() {
    if (!this.bin) {
      console.log(`[ide] OpenVSCode Server not found (IDE_BIN=${this.cfg.ideBin}) – IDE switched off`);
      return;
    }
    this.prepareWorkspace();
    this.patchProduct();
    this.installHelper();
    this.writeMachineSettings();
    this.stopping = false;
    this.spawn();
  }

  spawn() {
    const c = this.cfg;
    const args = [
      '--host', '127.0.0.1',
      '--port', String(c.idePort),
      '--without-connection-token', // only reachable through the backend (127.0.0.1)
      '--server-base-path', `${c.basePath || ''}/ide`,
      '--server-data-dir', c.ideDataDir,
      '--user-data-dir', c.ideDataDir,
      '--extensions-dir', this.extensionsDir,
      '--telemetry-level', 'off',
    ];
    const env = {
      ...process.env,
      R4MC_URL: `http://127.0.0.1:${c.httpPort}${c.basePath || ''}`,
      R4MC_WORKSPACE: c.workspaceDir,
      R4MC_ROOT: c.r4mcRoot,
      // r4mc in the terminal and in the tasks
      PATH: [path.join(c.r4mcRoot, 'tools', 'bin'), process.env.PATH].join(path.delimiter),
    };
    delete env.NODE_ENV; // otherwise passed to the students' terminals
    delete env.PORT;
    this.ready = false;
    // own process group: the start script starts node as a child – stop() ends both
    const proc = spawn(this.bin, args, { env, cwd: c.workspaceDir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    this.proc = proc;
    const log = (b) => {
      for (const line of b.toString().split('\n')) {
        if (!line.trim()) continue;
        if (/Web UI available|Server bound to|Extension host agent listening/.test(line)) this.ready = true;
        if (/error|fail/i.test(line)) console.error(`[ide] ${line}`);
      }
    };
    proc.stdout.on('data', log);
    proc.stderr.on('data', log);
    proc.on('error', (e) => console.error(`[ide] start failed: ${e.message}`));
    proc.on('exit', (code, sig) => {
      this.proc = null;
      this.ready = false;
      if (this.stopping) return;
      this.restarts += 1;
      const delay = Math.min(30000, 1000 * 2 ** Math.min(this.restarts, 5));
      console.error(`[ide] OpenVSCode Server ended (${sig || code}) – restart in ${delay / 1000} s`);
      setTimeout(() => !this.stopping && this.spawn(), delay).unref();
    });
    console.log(`[ide] OpenVSCode Server on 127.0.0.1:${c.idePort} (under ${c.basePath || ''}/ide/), workspace ${c.workspaceDir}`);
  }

  stop() {
    this.stopping = true;
    if (!this.proc) return;
    try {
      process.kill(-this.proc.pid, 'SIGTERM');
    } catch {
      this.proc.kill('SIGTERM');
    }
  }

  /** Defaults of the browser side in product.json (Dockerfile does it at build time already) */
  patchProduct() {
    try {
      const { patchProduct, DEFAULTS } = require(path.join(this.cfg.ideAssetsDir, 'patch-product.js'));
      BROWSER_DEFAULTS = DEFAULTS;
      if (patchProduct(path.dirname(path.dirname(fs.realpathSync(this.bin))))) console.log('[ide] product.json patched');
    } catch (e) {
      console.error(`[ide] product.json not patched (${e.message}) – the editor shows its own start page`);
    }
  }

  /** Helper extension (status bar buttons, r4mc.currentFile) into the extensions folder */
  installHelper() {
    const src = path.join(this.cfg.ideAssetsDir, 'extension');
    const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
    const dst = path.join(this.extensionsDir, `${pkg.publisher}.${pkg.name}-${pkg.version}`);
    try {
      fs.mkdirSync(this.extensionsDir, { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    } catch (e) {
      if (!fs.existsSync(dst)) console.error(`[ide] helper extension not installed: ${e.message}`);
    }
  }

  /**
   * Settings of the editor. OpenVSCode Server keeps them on the server: <data>/Machine/settings.json
   * (rewritten at every start) and <data>/User/settings.json (the students' own settings; created
   * once, then only missing defaults are added – what a student has changed stays).
   */
  writeMachineSettings() {
    const s = {
      'workbench.colorTheme': 'Default Dark Modern',
      'workbench.startupEditor': 'none',
      'workbench.tips.enabled': false,
      'workbench.welcomePage.walkthroughs.openOnInstall': false,
      'workbench.enableExperiments': false,
      'workbench.secondarySideBar.defaultVisibility': 'hidden',
      'security.workspace.trust.enabled': false,
      'telemetry.telemetryLevel': 'off',
      'update.mode': 'none',
      'extensions.autoUpdate': false,
      'extensions.autoCheckUpdates': false,
      'extensions.ignoreRecommendations': true,
      'chat.disableAIFeatures': true,
      'chat.commandCenter.enabled': false,
      'git.openRepositoryInParentFolders': 'never',
      'explorer.confirmDelete': true,
      'workbench.localHistory.maxFileEntries': 200,
      'workbench.localHistory.maxFileSize': 1024,
      'files.autoSave': 'afterDelay',
      'task.saveBeforeRun': 'always',
      'debug.onTaskErrors': 'abort',
      'terminal.integrated.defaultProfile.linux': 'bash',
      'clangd.path': this.cfg.ideClangd,
      'clangd.checkUpdates': false,
      'clangd.arguments': ['--header-insertion=never', '--log=error'],
      'cortex-debug.gdbPath': this.cfg.ideGdb,
      'cortex-debug.showRTOS': false,
      'cortex-debug.enableTelemetry': false,
    };
    const machine = path.join(this.cfg.ideDataDir, 'Machine', 'settings.json');
    fs.mkdirSync(path.dirname(machine), { recursive: true });
    fs.writeFileSync(machine, JSON.stringify(s, null, 2) + '\n');

    const user = path.join(this.cfg.ideDataDir, 'User', 'settings.json');
    fs.mkdirSync(path.dirname(user), { recursive: true });
    let own = {};
    try {
      own = JSON.parse(fs.readFileSync(user, 'utf8'));
    } catch {
      if (fs.existsSync(user)) return; // with comments or broken: the student's file, leave it alone
    }
    const merged = { ...s, ...own };
    if (JSON.stringify(merged) !== JSON.stringify(own)) fs.writeFileSync(user, JSON.stringify(merged, null, 2) + '\n');
  }

  // ---------------------------------------------------------------------------------------------
  // HTTP/WebSocket proxy  /ide/*  ->  OpenVSCode Server
  // ---------------------------------------------------------------------------------------------

  /** Express middleware for /ide (mounted with app.use('/ide', …)) */
  httpMiddleware() {
    return (req, res) => {
      if (!this.bin) return res.status(404).type('html').send(UNAVAILABLE_PAGE);
      if (!this.proc) return res.status(503).set('Retry-After', '2').type('html').send(STARTING_PAGE);
      if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) return res.status(403).send('Forbidden (origin)');
      req.url = req.originalUrl; // the IDE runs under the base path <BASE_PATH>/ide itself
      const start = `${this.cfg.basePath || ''}/ide`;
      if (req.method === 'GET' && (req.url.split('?')[0] === start || req.url.split('?')[0] === `${start}/`)) {
        return this.serveWorkbench(req, res);
      }
      this.proxyServer.web(req, res);
    };
  }

  /**
   * The start page of the editor: the browser part of VS Code takes its settings from the attribute
   * data-settings (workbench construction options), not from the server's settings files. Here the
   * defaults of the web console are added (no workspace trust question, no start page/AI chat, dark).
   */
  serveWorkbench(req, res) {
    const headers = { ...req.headers, 'accept-encoding': 'identity' }; // keep Host: remoteAuthority of the page
    const up = http.request(
      { host: '127.0.0.1', port: this.cfg.idePort, path: req.url, method: 'GET', headers },
      (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => {
          let body = Buffer.concat(chunks).toString('utf8');
          if (r.statusCode === 200 && /text\/html/.test(r.headers['content-type'] || '')) {
            body = body.replace(/(id="vscode-workbench-web-configuration"\s+data-settings=")([^"]*)(")/, (m, a, enc, z) => {
              try {
                const opts = JSON.parse(enc.replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
                opts.enableWorkspaceTrust = false;
                opts.configurationDefaults = { ...(opts.configurationDefaults || {}), ...BROWSER_DEFAULTS };
                opts.productConfiguration = {
                  ...(opts.productConfiguration || {}),
                  configurationDefaults: { ...BROWSER_DEFAULTS },
                };
                const out = JSON.stringify(opts).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
                return a + out + z;
              } catch {
                return m;
              }
            });
          }
          const h = { ...r.headers };
          delete h['content-length'];
          delete h['content-encoding'];
          res.writeHead(r.statusCode, h);
          res.end(body);
        });
      },
    );
    up.on('error', () => {
      if (!res.headersSent) res.status(503).set('Retry-After', '2').type('html').send(STARTING_PAGE);
    });
    up.end();
  }

  /** For server.on('upgrade'): true if the request belongs to the IDE */
  handleUpgrade(req, socket, head) {
    const start = `${this.cfg.basePath || ''}/ide`;
    if (!req.url.startsWith(`${start}/`) && req.url !== start) return false;
    // only the web console itself: another web page in the same browser must not reach the editor
    // (its terminal is a shell in the container)
    if (!this.proc || !sameOrigin(req)) {
      if (this.proc) console.error(`[ide] WebSocket from a foreign origin refused: ${req.headers.origin}`);
      socket.destroy();
      return true;
    }
    this.proxyServer.ws(req, socket, head);
    return true;
  }

  // ---------------------------------------------------------------------------------------------
  // Workspace files
  // ---------------------------------------------------------------------------------------------

  tasksJson() {
    const env = {}; // R4MC_URL/R4MC_WORKSPACE come from the environment of the IDE (spawn)
    const task = (label, args, extra = {}) => ({
      label,
      type: 'process',
      command: 'r4mc',
      args,
      options: { env },
      problemMatcher: GCC_MATCHER,
      presentation: { reveal: 'always', panel: 'shared', clear: true, showReuseMessage: false },
      ...extra,
    });
    return {
      version: '2.0.0',
      tasks: [
        task('Build & load into the simulator', ['load', '${command:r4mc.currentFile}', '--debug-elf', '${workspaceFolder}/.debug/firmware.elf'], {
          group: { kind: 'build', isDefault: true },
          detail: 'Builds the project of the open file and starts it in the experiment selected in the web console',
        }),
        task('Build only', ['build', '${command:r4mc.currentFile}'], { detail: 'make in the project of the open file' }),
        task('Clean', ['clean', '${command:r4mc.currentFile}'], { problemMatcher: [], detail: 'make clean' }),
      ],
    };
  }

  launchJson() {
    const cfg = {
      name: 'Debug in the simulator',
      type: 'cortex-debug',
      request: 'launch',
      servertype: 'external',
      gdbTarget: `localhost:${this.cfg.renodeGdbPort}`,
      gdbPath: this.cfg.ideGdb,
      executable: '${workspaceFolder}/.debug/firmware.elf',
      preLaunchTask: 'Build & load into the simulator',
      // the task has just started the firmware: restart it from the reset vector and stop at main()
      overrideLaunchCommands: ['monitor sysbus.sysctl ResetMcu'],
      overrideRestartCommands: ['monitor sysbus.sysctl ResetMcu'],
      overrideResetCommands: ['monitor sysbus.sysctl ResetMcu'],
      runToEntryPoint: 'main',
      showDevDebugOutput: 'none',
    };
    if (this.svdAvailable) cfg.svdFile = this.cfg.svdPath;
    return { version: '0.2.0', configurations: [cfg] };
  }

  settingsJson() {
    return {
      'files.exclude': { '.debug': true, '**/*.o': true, '**/*.d': true },
      'search.exclude': { '**/*.map': true },
      'files.associations': { '*.h': 'c' },
      'C_Cpp.intelliSenseEngine': 'disabled',
    };
  }

  /** clangd (code completion, errors while typing, go to definition) for arm-none-eabi */
  clangd() {
    const common = path.join(this.cfg.r4mcRoot, 'common');
    return [
      `${MANAGED_MARK} v${MANAGED_VERSION} – delete this line to keep your own changes`,
      'CompileFlags:',
      '  Add:',
      '    - --target=arm-none-eabi',
      '    - -mcpu=cortex-m4',
      '    - -mthumb',
      '    - -mfloat-abi=soft',
      `    - -I${common}`,
      '    - -isystem/usr/lib/arm-none-eabi/include',
      '    - -Wall',
      'Diagnostics:',
      '  UnusedIncludes: None',
      '',
    ]
      .map((l) => (l.startsWith('//') ? l.replace('//', '#') : l))
      .join('\n');
  }
}

/** Request from a page of this server (Origin = Host)? Without Origin (curl, r4mc): yes */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** Write a workspace file unless the user has taken it over (= removed the marker line) */
function writeManaged(file, content) {
  const text =
    typeof content === 'string'
      ? content
      : `${MANAGED_MARK} v${MANAGED_VERSION} – updated by the web console; delete this line to keep your own changes\n${JSON.stringify(content, null, 2)}\n`;
  const mark = text.split('\n')[0];
  if (fs.existsSync(file)) {
    const first = fs.readFileSync(file, 'utf8').split('\n')[0];
    const own = !/renode4mc-managed/.test(first);
    if (own || first === mark) return; // own version, or already current
  }
  fs.writeFileSync(file, text);
}

const PAGE_STYLE =
  'body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#1f1f1f;' +
  'color:#ccc;font:14px system-ui,sans-serif}div{max-width:460px;text-align:center;line-height:1.5}' +
  '.sp{width:28px;height:28px;margin:0 auto 14px;border:3px solid #444;border-top-color:#38bdf8;border-radius:50%;' +
  'animation:r 1s linear infinite}@keyframes r{to{transform:rotate(360deg)}}code{color:#38bdf8}';
const STARTING_PAGE = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2"><style>${PAGE_STYLE}</style><div><div class="sp"></div>The editor is starting …</div>`;
const UNAVAILABLE_PAGE = `<!doctype html><meta charset="utf-8"><style>${PAGE_STYLE}</style><div>The IDE is not part of this installation.<br>Start the web console with Docker (<code>StartDocker.sh</code>), or set <code>IDE_BIN</code> to OpenVSCode Server.</div>`;

module.exports = { Ide, PROJECT_NAME };
