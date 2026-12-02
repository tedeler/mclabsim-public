#!/usr/bin/env node
// r4mc – build a TM4C1294 project and load it into the web console (simulator).
//
//   r4mc build [path]                 make in the project that contains <path> (file or folder)
//   r4mc load  [path] [options]       build, then start the experiment selected in the web console
//                                     with this firmware
//   r4mc clean [path]                 make clean
//
// Options of "load":
//   --no-build              only load (the ELF must exist, e.g. from "make load")
//   --experiment <id>       experiment to start (default: the one selected in the web console)
//   --debug-elf <file>      also copy the ELF there (fixed path for the debugger, see .vscode/launch.json)
//
// <path> may be any file or folder inside a project (a folder with a Makefile). Without a path, or if the
// path is not inside a project: the only project of the workspace, otherwise the one used last.
// Environment: R4MC_URL (web console, default http://localhost:3000), R4MC_WORKSPACE (folder with the
// projects, only for the fallback above).
//
// Compiler messages are printed with absolute file names, so the editor can link them to the source
// (VS Code problem matcher "$gcc").
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const URL_BASE = (process.env.R4MC_URL || 'http://localhost:3000').replace(/\/+$/, '');
const WORKSPACE = process.env.R4MC_WORKSPACE ? path.resolve(process.env.R4MC_WORKSPACE) : null;
const LAST_FILE = WORKSPACE ? path.join(WORKSPACE, '.debug', 'last-project') : null;

function fail(msg) {
  console.error(`r4mc: ${msg}`);
  process.exit(1);
}

function isProject(dir) {
  return fs.existsSync(path.join(dir, 'Makefile'));
}

/** Projects of the workspace: direct sub-folders with a Makefile */
function workspaceProjects() {
  if (!WORKSPACE || !fs.existsSync(WORKSPACE)) return [];
  return fs
    .readdirSync(WORKSPACE, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && isProject(path.join(WORKSPACE, d.name)))
    .map((d) => path.join(WORKSPACE, d.name));
}

function findProject(arg) {
  if (arg) {
    let dir = path.resolve(arg);
    if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
    for (;;) {
      if (WORKSPACE && path.resolve(dir) === WORKSPACE) break; // the workspace itself is no project
      if (isProject(dir)) return dir;
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  const all = workspaceProjects();
  if (all.length === 1) return all[0];
  try {
    const last = fs.readFileSync(LAST_FILE, 'utf8').trim();
    if (last && isProject(last)) return last;
  } catch {
    /* no last project */
  }
  if (!all.length) fail(arg ? `"${arg}" is not inside a project (a folder with a Makefile)` : 'no project found');
  fail(
    `which project? Open a file of the project in the editor and try again.\n  Projects: ${all
      .map((p) => path.basename(p))
      .join(', ')}`,
  );
}

function remember(dir) {
  if (!LAST_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LAST_FILE), { recursive: true });
    fs.writeFileSync(LAST_FILE, dir);
  } catch {
    /* only a convenience */
  }
}

/** gcc/make prints file names relative to the project folder – make them absolute */
const DIAG = /^((?:\.\.?\/)?[^\s:/][^:\n]*?):(\d+)(?::(\d+))?:\s*(fatal error|error|warning|note)\b/;
function absolutize(line, dir) {
  const m = DIAG.exec(line);
  if (!m || path.isAbsolute(m[1])) return line;
  const abs = path.resolve(dir, m[1]);
  return fs.existsSync(abs) ? abs + line.slice(m[1].length) : line;
}

function make(dir, target) {
  return new Promise((resolve) => {
    const args = ['--no-print-directory', '-C', dir];
    if (target) args.push(target);
    const p = spawn('make', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const [src, dst] of [
      [p.stdout, process.stdout],
      [p.stderr, process.stderr],
    ]) {
      let rest = '';
      src.on('data', (b) => {
        const lines = (rest + b.toString()).split('\n');
        rest = lines.pop();
        for (const l of lines) dst.write(absolutize(l, dir) + '\n');
      });
      src.on('end', () => rest && dst.write(absolutize(rest, dir) + '\n'));
    }
    p.on('error', (e) => {
      console.error(`r4mc: make cannot be started: ${e.message}`);
      resolve(127);
    });
    p.on('close', (code) => resolve(code ?? 1));
  });
}

/** The program built by make: <folder>.elf/.out, otherwise the newest .elf/.out in the folder */
function findElf(dir) {
  const base = path.basename(dir);
  for (const ext of ['.elf', '.out']) {
    const f = path.join(dir, base + ext);
    if (fs.existsSync(f)) return f;
  }
  const all = fs
    .readdirSync(dir)
    .filter((f) => /\.(elf|out)$/i.test(f))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return all[0] || null;
}

async function load(dir, { experiment, debugElf }) {
  const elf = findElf(dir);
  if (!elf) fail(`no .elf/.out in ${dir} – build first`);
  if (debugElf) {
    fs.mkdirSync(path.dirname(path.resolve(debugElf)), { recursive: true });
    fs.copyFileSync(elf, path.resolve(debugElf));
  }
  const fd = new FormData();
  if (experiment) fd.append('experiment_id', experiment);
  fd.append('file', new Blob([fs.readFileSync(elf)]), path.basename(elf));
  console.log(`Loading ${path.basename(elf)} into the simulator (${URL_BASE}) …`);
  let res;
  try {
    res = await fetch(`${URL_BASE}/api/firmware`, { method: 'POST', body: fd });
  } catch (e) {
    fail(`the web console does not answer at ${URL_BASE} (${e.cause?.code || e.message}). Is it running?`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (body.log?.length) console.error(body.log.join('\n'));
    fail(body.error || `HTTP ${res.status}`);
  }
  console.log(`✔ Running in the simulator: ${body.experiment?.title || body.experiment?.id || '?'}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv.shift();
  const opts = { build: true, experiment: null, debugElf: null };
  let target = null;
  while (argv.length) {
    const a = argv.shift();
    if (a === '--no-build') opts.build = false;
    else if (a === '--experiment') opts.experiment = argv.shift();
    else if (a === '--debug-elf') opts.debugElf = argv.shift();
    else if (a.startsWith('--')) fail(`unknown option ${a}`);
    else target = a;
  }
  if (!['build', 'load', 'clean'].includes(cmd)) {
    console.log('usage: r4mc build|load|clean [path] [--no-build] [--experiment <id>] [--debug-elf <file>]');
    process.exit(cmd ? 2 : 0);
  }
  const dir = findProject(target);
  remember(dir);
  console.log(`Project: ${path.basename(dir)}`);
  if (cmd === 'clean') process.exit(await make(dir, 'clean'));
  if (cmd === 'build' || opts.build) {
    const code = await make(dir, 'all');
    if (code !== 0) fail(`build failed (make exit code ${code})`);
    if (cmd === 'build') return console.log('✔ Build finished');
  }
  await load(dir, opts);
}

main().catch((e) => fail(e.message));
