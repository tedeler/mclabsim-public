'use strict';
/**
 * Connection to the history service (webconsole/history/server.js, docs/IDE.md "History").
 *
 * The service keeps the snapshots in its own container and only READS the projects. Restoring is done
 * here, because this backend may write to the projects: first a snapshot of the current state
 * ("Before restore" – so a restore can be undone as well), then the old contents are written, then
 * another snapshot that shows the restore in the history.
 */
const fs = require('fs');
const path = require('path');

const PROJECT = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
// same rules as the history service: these files are not part of the history
const SKIP_DIRS = new Set(['.git', '.debug', 'node_modules', '.cache']);
const SKIP_FILE = /\.(elf|out|map|o|d|a|bin|hex)$/i;

class History {
  constructor({ url, workspaceDir }) {
    this.url = (url || '').replace(/\/+$/, '');
    this.ws = path.resolve(workspaceDir);
  }

  get enabled() {
    return !!this.url;
  }

  async _req(p, { method = 'GET', body, raw = false, timeout = 15000 } = {}) {
    if (!this.url) throw Object.assign(new Error('History is not configured (HISTORY_URL)'), { status: 503 });
    let res;
    try {
      res = await fetch(this.url + p, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      throw Object.assign(new Error(`History service not reachable (${e.cause?.code || e.message})`), { status: 503 });
    }
    if (!res.ok) {
      const b = await res.json().catch(() => ({}));
      throw Object.assign(new Error(b.error || `History: HTTP ${res.status}`), { status: res.status });
    }
    return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
  }

  status() {
    return this._req('/status', { timeout: 4000 });
  }

  snapshot(label) {
    return this._req('/snapshot', { method: 'POST', body: { label } });
  }

  log(project) {
    return this._req(`/log?project=${encodeURIComponent(checkProject(project))}`);
  }

  projects() {
    return this._req('/projects');
  }

  deleted(project) {
    return this._req(`/deleted?project=${encodeURIComponent(checkProject(project))}`);
  }

  diff(rev, file) {
    return this._req(`/diff?rev=${encodeURIComponent(checkRev(rev))}&path=${encodeURIComponent(checkPath(file))}`);
  }

  file(rev, file) {
    return this._req(`/file?rev=${encodeURIComponent(checkRev(rev))}&path=${encodeURIComponent(checkPath(file))}`, { raw: true });
  }

  /**
   * Restore one file (file) or a whole project (project) from snapshot rev.
   * Project: files of the snapshot are written, files that did not exist then are removed
   * (build results stay). Returns { restored, removed, before }.
   */
  async restore({ rev, file, project, whenText }) {
    checkRev(rev);
    const what = file ? checkPath(file) : `project ${checkProject(project)}`;
    // time of the snapshot as the browser shows it (the server's time zone may differ)
    const stamp = whenText ? ` (state ${String(whenText).replace(/[^\w :.,/-]/g, '').slice(0, 24)})` : '';
    const before = await this.snapshot(`Before restoring ${what}`);
    let restored = 0;
    let removed = 0;
    if (file) {
      let data = null;
      try {
        data = await this.file(rev, file);
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      if (data) {
        this._write(file, data);
        restored = 1;
      } else {
        // the file did not exist then (e.g. undo of restoring a deleted file): that is its state
        fs.rmSync(this._abs(file), { force: true });
        removed = 1;
      }
    } else {
      const files = await this._req(`/files?rev=${encodeURIComponent(rev)}&project=${encodeURIComponent(project)}`);
      const keep = new Set(files);
      for (const f of files) {
        this._write(f, await this.file(rev, f));
        restored++;
      }
      for (const f of listFiles(this.ws, project)) {
        if (!keep.has(f)) {
          fs.rmSync(this._abs(f), { force: true });
          removed++;
        }
      }
    }
    await this.snapshot(`Restored ${what}${stamp}`).catch(() => {});
    return { restored, removed, before: before.rev };
  }

  _abs(rel) {
    const abs = path.resolve(this.ws, checkPath(rel));
    if (!abs.startsWith(this.ws + path.sep)) throw Object.assign(new Error('invalid path'), { status: 400 });
    return abs;
  }

  _write(rel, data) {
    const abs = this._abs(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }
}

function listFiles(ws, project, rel = project, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(ws, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) listFiles(ws, project, r, out);
    } else if (e.isFile() && !SKIP_FILE.test(e.name)) out.push(r);
  }
  return out;
}

function checkProject(p) {
  if (!PROJECT.test(p || '')) throw Object.assign(new Error('Invalid project name'), { status: 400 });
  return p;
}
function checkRev(r) {
  if (!/^[0-9a-f]{7,40}$/.test(r || '')) throw Object.assign(new Error('Invalid snapshot'), { status: 400 });
  return r;
}
function checkPath(p) {
  const n = path.posix.normalize(String(p || ''));
  const parts = n.split('/');
  if (n.startsWith('/') || parts.includes('..') || parts.length < 2 || !PROJECT.test(parts[0])) {
    throw Object.assign(new Error('Invalid file name'), { status: 400 });
  }
  return n;
}

module.exports = { History };
