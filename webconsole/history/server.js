#!/usr/bin/env node
'use strict';
/**
 * History of the IDE projects (docs/IDE.md, "History"): automatic snapshots that the students cannot
 * reach from the editor.
 *
 * Runs as its own container (docker-compose.yml, service "history") with the projects mounted READ-ONLY
 * and its own volume for the history. The IDE's terminal runs in the other container, so neither
 * "rm -rf" nor "git reset" there can touch the history. The HTTP API only reads and adds snapshots –
 * there is no request that deletes or rewrites anything. Restoring is done by the web console backend
 * (it has write access to the projects): it asks this service for the old contents.
 *
 * How: the projects are mirrored into HISTORY_DIR/work (without build results and nested .git folders)
 * and committed there with git. A snapshot is taken DEBOUNCE_MS after the last change, at the latest
 * MAX_WAIT_MS after the first one (auto-save writes every second while somebody types), on request
 * (Build & load, before a restore) and every SCAN_MS as a safety net. Unchanged states add nothing.
 *
 * Environment: HISTORY_SOURCE (/data/projects), HISTORY_DIR (/history), HISTORY_PORT (3200),
 * HISTORY_HOST (0.0.0.0), DEBOUNCE_MS (5000), MAX_WAIT_MS (30000), SCAN_MS (30000),
 * MAX_FILE_BYTES (2 MiB).
 *
 * API (JSON unless noted):
 *   GET  /status                       { ok, source, count, last: { rev, time, label } }
 *   POST /snapshot { label }           { rev, changed }   – snapshot now
 *   GET  /log?project=&limit=          [{ rev, parent, time, label, changes: [{ status, path }] }]
 *   GET  /files?rev=&project=          [path]             – files of a project in a snapshot
 *   GET  /file?rev=&path=              raw contents
 *   GET  /diff?rev=&path=              { diff }           – snapshot -> current file (unified)
 *   GET  /deleted?project=             [{ path, rev, time }] – deleted files and their last version
 *   GET  /projects                     [{ name, exists }] – every project that was ever saved
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');

const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
const SOURCE = path.resolve(process.env.HISTORY_SOURCE || '/data/projects');
const DIR = path.resolve(process.env.HISTORY_DIR || '/history');
const WORK = path.join(DIR, 'work');
const PORT = int(process.env.HISTORY_PORT, 3200);
const HOST = process.env.HISTORY_HOST || '0.0.0.0';
const DEBOUNCE_MS = int(process.env.DEBOUNCE_MS, 5000);
const MAX_WAIT_MS = int(process.env.MAX_WAIT_MS, 30000);
const SCAN_MS = int(process.env.SCAN_MS, 30000);
const MAX_FILE_BYTES = int(process.env.MAX_FILE_BYTES, 2 * 1024 * 1024);

// not part of the history: build results, the debugger's copy, editor/tool folders
const SKIP_DIRS = new Set(['.git', '.debug', 'node_modules', '.cache']);
const SKIP_FILE = /\.(elf|out|map|o|d|a|bin|hex)$/i;
const PROJECT = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

// ---------------------------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------------------------
function git(args, { input, encoding = 'utf8', ok = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile(
      'git',
      args,
      {
        cwd: WORK,
        encoding: encoding === 'buffer' ? 'buffer' : 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'renode4mc history',
          GIT_AUTHOR_EMAIL: 'history@renode4mc',
          GIT_COMMITTER_NAME: 'renode4mc history',
          GIT_COMMITTER_EMAIL: 'history@renode4mc',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        if (!ok.includes(code)) return reject(new Error(`git ${args[0]}: ${String(stderr || err?.message).trim()}`));
        resolve({ code, stdout });
      },
    );
    if (input !== undefined) p.stdin.end(input);
  });
}

async function init() {
  fs.mkdirSync(WORK, { recursive: true });
  if (!fs.existsSync(path.join(WORK, '.git'))) {
    await git(['init', '-q', '-b', 'history']);
    console.log(`[history] new history in ${WORK}`);
  }
  // never clean up anything automatically; file names as they are
  for (const [k, v] of [
    ['gc.auto', '0'],
    ['gc.reflogExpire', 'never'],
    ['gc.reflogExpireUnreachable', 'never'],
    ['core.quotepath', 'false'],
    ['core.autocrlf', 'false'],
    ['commit.gpgsign', 'false'],
  ]) {
    await git(['config', k, v]);
  }
}

// ---------------------------------------------------------------------------------------------
// Mirror SOURCE -> WORK
// ---------------------------------------------------------------------------------------------
function walk(root, rel = '', out = new Map()) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(root, r, out);
    } else if (e.isFile() && !SKIP_FILE.test(e.name)) {
      out.set(r, path.join(root, r));
    }
  }
  return out;
}

/** Copies changed files, removes deleted ones; true if anything changed */
function mirror() {
  const src = walk(SOURCE);
  const dst = walk(WORK);
  let changed = false;
  for (const [rel, file] of src) {
    let data;
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_FILE_BYTES) continue;
      data = fs.readFileSync(file);
    } catch {
      continue; // removed meanwhile
    }
    const target = path.join(WORK, rel);
    let old = null;
    try {
      old = fs.readFileSync(target);
    } catch {
      /* new file */
    }
    if (!old || !old.equals(data)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      changed = true;
    }
  }
  // removed in the projects -> removed in the snapshot (a file that grew too big keeps its last version)
  for (const rel of dst.keys()) {
    if (!src.has(rel)) {
      fs.rmSync(path.join(WORK, rel), { force: true });
      changed = true;
    }
  }
  removeEmptyDirs(WORK);
  return changed;
}

function removeEmptyDirs(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === '.git') continue;
    const d = path.join(dir, e.name);
    removeEmptyDirs(d);
    if (!fs.readdirSync(d).length) fs.rmdirSync(d);
  }
}

// ---------------------------------------------------------------------------------------------
// Snapshots (serialised)
// ---------------------------------------------------------------------------------------------
let chain = Promise.resolve();
function serial(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

let last = null; // { rev, time, label }
let lastError = null;

function snapshot(label = 'Auto-save') {
  return serial(async () => {
    try {
      mirror();
      await git(['add', '-A']);
      const { code } = await git(['diff', '--cached', '--quiet'], { ok: [0, 1] });
      const head = await git(['rev-parse', '--verify', '-q', 'HEAD'], { ok: [0, 1] });
      if (code === 0 && head.code === 0) {
        lastError = null;
        return { rev: last?.rev || head.stdout.trim(), changed: false };
      }
      await git(['commit', '-q', '--allow-empty', '-m', String(label).slice(0, 200)]);
      const rev = (await git(['rev-parse', 'HEAD'])).stdout.trim();
      last = { rev, time: Date.now(), label };
      lastError = null;
      return { rev, changed: true };
    } catch (e) {
      lastError = e.message;
      console.error(`[history] snapshot failed: ${e.message}`);
      throw e;
    }
  });
}

// debounce with maximum wait (auto-save writes every second while somebody types)
let debounceTimer = null;
let firstChange = 0;
function changed() {
  const now = Date.now();
  if (!firstChange) firstChange = now;
  clearTimeout(debounceTimer);
  const wait = Math.max(0, Math.min(DEBOUNCE_MS, firstChange + MAX_WAIT_MS - now));
  debounceTimer = setTimeout(() => {
    firstChange = 0;
    snapshot('Auto-save').catch(() => {});
  }, wait);
}

function watch() {
  // the projects folder may not exist yet (the web console creates it a moment later): try again
  let watcher = null;
  const start = () => {
    if (watcher || !fs.existsSync(SOURCE)) return;
    try {
      watcher = fs.watch(SOURCE, { recursive: true }, (_ev, file) => {
        const name = String(file || '');
        if (name.split(/[\\/]/).some((p) => SKIP_DIRS.has(p)) || SKIP_FILE.test(name)) return;
        changed();
      });
      watcher.on('error', (e) => {
        console.error(`[history] watching failed (${e.message}) – trying again`);
        watcher.close();
        watcher = null;
      });
      console.log(`[history] watching ${SOURCE}`);
    } catch (e) {
      watcher = null;
      console.error(`[history] cannot watch ${SOURCE} (${e.message}) – the periodic scan still saves`);
    }
  };
  start();
  setInterval(start, 10000).unref();
  // safety net, also without file events
  setInterval(() => snapshot('Auto-save').catch(() => {}), SCAN_MS).unref();
}

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------
function checkProject(p) {
  if (!PROJECT.test(p || '')) throw Object.assign(new Error('invalid project'), { status: 400 });
  return p;
}
function checkRev(r) {
  if (!/^[0-9a-f]{7,40}$/.test(r || '')) throw Object.assign(new Error('invalid rev'), { status: 400 });
  return r;
}
function checkPath(p) {
  const n = path.posix.normalize(String(p || ''));
  if (!n || n.startsWith('/') || n.startsWith('..') || n.includes('/../') || !PROJECT.test(n.split('/')[0]) || n.split('/').length < 2) {
    throw Object.assign(new Error('invalid path'), { status: 400 });
  }
  return n;
}

async function log(project, limit) {
  const SEP = '\x1e';
  const { stdout } = await git(['log', `--max-count=${limit}`, `--format=${SEP}%H%x1f%ct%x1f%P%x1f%s`, '--name-status', '--', `${project}/`], { ok: [0, 128] });
  return stdout
    .split(SEP)
    .filter((b) => b.trim())
    .map((b) => {
      const [head, ...rest] = b.split('\n');
      const [rev, ct, parents, label] = head.split('\x1f');
      const changes = rest
        .filter((l) => l.trim())
        .map((l) => {
          const [status, ...p] = l.split('\t');
          return { status: status[0], path: p[p.length - 1] };
        });
      // parent = the state before this snapshot ("restore the version before this change")
      return { rev, parent: parents.split(' ')[0] || null, time: Number(ct) * 1000, label, changes };
    });
}

async function deleted(project) {
  const { stdout } = await git(['log', '--diff-filter=D', '--format=\x1e%H%x1f%ct', '--name-only', '--', `${project}/`], { ok: [0, 128] });
  const seen = new Map();
  for (const b of stdout.split('\x1e').filter((x) => x.trim())) {
    const [head, ...files] = b.split('\n');
    const [rev, ct] = head.split('\x1f');
    for (const f of files.filter(Boolean)) {
      if (seen.has(f) || fs.existsSync(path.join(SOURCE, f))) continue;
      seen.set(f, { path: f, rev: `${rev}~1`, time: Number(ct) * 1000 });
    }
  }
  // the parent of the deleting snapshot has the last version
  const out = [];
  for (const d of seen.values()) {
    const r = await git(['rev-parse', '--verify', '-q', d.rev], { ok: [0, 1] });
    if (r.code === 0) out.push({ ...d, rev: r.stdout.trim() });
  }
  return out;
}

async function diff(rev, file) {
  const old = (await git(['show', `${rev}:${file}`], { encoding: 'buffer', ok: [0, 128] })).stdout;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r4mc-diff-'));
  try {
    const a = path.join(tmp, 'a');
    fs.writeFileSync(a, old || '');
    const cur = path.join(SOURCE, file);
    const b = fs.existsSync(cur) ? cur : '/dev/null';
    const { stdout } = await git(['diff', '--no-index', '--no-color', '-U3', '--', a, b], { ok: [0, 1] });
    // headers with the temporary names -> file name
    const body = stdout.split('\n').filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file|deleted file)/.test(l));
    return body.join('\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------
function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const q = Object.fromEntries(url.searchParams);
  try {
    if (req.method === 'GET' && url.pathname === '/status') {
      const c = await git(['rev-list', '--count', 'HEAD'], { ok: [0, 128] });
      return send(res, 200, { ok: !lastError, error: lastError, source: SOURCE, count: Number(c.stdout.trim()) || 0, last });
    }
    if (req.method === 'POST' && url.pathname === '/snapshot') {
      let body = '';
      for await (const c of req) body += c;
      let label = 'Snapshot';
      try {
        label = String(JSON.parse(body || '{}').label || label);
      } catch {
        /* default label */
      }
      return send(res, 200, await snapshot(label));
    }
    if (req.method === 'GET' && url.pathname === '/log') {
      return send(res, 200, await log(checkProject(q.project), Math.min(1000, int(q.limit, 300))));
    }
    if (req.method === 'GET' && url.pathname === '/files') {
      const p = checkProject(q.project);
      const { stdout } = await git(['ls-tree', '-r', '--name-only', checkRev(q.rev), '--', `${p}/`]);
      return send(res, 200, stdout.split('\n').filter(Boolean));
    }
    if (req.method === 'GET' && url.pathname === '/file') {
      const r = await git(['show', `${checkRev(q.rev)}:${checkPath(q.path)}`], { encoding: 'buffer', ok: [0, 128] });
      if (r.code) return send(res, 404, { error: 'not in this snapshot' });
      return send(res, 200, r.stdout, 'application/octet-stream');
    }
    if (req.method === 'GET' && url.pathname === '/diff') {
      return send(res, 200, { diff: await diff(checkRev(q.rev), checkPath(q.path)) });
    }
    if (req.method === 'GET' && url.pathname === '/projects') {
      const { stdout } = await git(['log', '--format=', '--name-only'], { ok: [0, 128] });
      const names = new Set(stdout.split('\n').filter(Boolean).map((f) => f.split('/')[0]).filter((n) => PROJECT.test(n)));
      return send(res, 200, [...names].sort().map((name) => ({ name, exists: fs.existsSync(path.join(SOURCE, name)) })));
    }
    if (req.method === 'GET' && url.pathname === '/deleted') {
      return send(res, 200, await deleted(checkProject(q.project)));
    }
    send(res, 404, { error: 'unknown request' });
  } catch (e) {
    send(res, e.status || 500, { error: e.message });
  }
});

init()
  .then(async () => {
    const head = await git(['log', '-1', '--format=%H%x1f%ct%x1f%s'], { ok: [0, 128] });
    if (head.code === 0 && head.stdout.trim()) {
      const [rev, ct, label] = head.stdout.trim().split('\x1f');
      last = { rev, time: Number(ct) * 1000, label };
    }
    await snapshot('Start of the web console').catch(() => {});
    watch();
    server.listen(PORT, HOST, () => console.log(`[history] ${SOURCE} -> ${WORK}, API on ${HOST}:${PORT}`));
  })
  .catch((e) => {
    console.error(`[history] start failed: ${e.message}`);
    process.exit(1);
  });

process.on('SIGTERM', () => {
  // take the last changes with us
  snapshot('Stop of the web console')
    .catch(() => {})
    .finally(() => process.exit(0));
});
