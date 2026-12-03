import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));

const REPO_URL = 'https://github.com/tedeler/mclabsim-public';

// Versionsangaben für den Über-Dialog, zur Build-Zeit eingesetzt.
// Git-Stand: aus dem Repository; im Docker-Build gibt es kein .git (siehe .dockerignore),
// dort kommt er aus der Build-Variable GIT_COMMIT (Dockerfile/docker-compose.yml).
function git(cmd) {
  try {
    return execSync(`git ${cmd}`, { cwd: HERE, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

const commit = process.env.GIT_COMMIT || git('rev-parse HEAD');
const branch = process.env.GIT_BRANCH || git('rev-parse --abbrev-ref HEAD');
const commitDate = process.env.GIT_DATE || git('log -1 --format=%cI');
// Release-Version aus dem Git-Tag (v0.01, ...), zwischen zwei Releases z. B. 0.01-3-gabc1234
// (3 Commits nach v0.01). Ohne Tag (z. B. flacher Klon): "unreleased".
// Download without git (release "Source code (zip)"): file VERSION in the repository root.
function versionFile() {
  try {
    return readFileSync(new URL('../../VERSION', import.meta.url), 'utf8').split(/\r?\n/)[0].trim();
  } catch {
    return '';
  }
}
const releaseVersion = (process.env.GIT_VERSION || git("describe --tags --match 'v[0-9]*'") || versionFile()).replace(/^v/, '');
// Nicht eingecheckte Änderungen kennzeichnen (nur wenn git verfügbar ist)
const dirty = !process.env.GIT_COMMIT && commit && git('status --porcelain') !== '';

const BUILD_INFO = {
  version: releaseVersion || 'unreleased',
  commit,
  dirty,
  branch: branch === 'HEAD' ? '' : branch,
  commitDate,
  buildDate: new Date().toISOString(),
  repoUrl: REPO_URL,
};

// Dev: `npm run dev` proxied API-Aufrufe zum Backend auf :3000.
// WebSockets (3333/3334) werden direkt angesprochen.
export default defineConfig({
  plugins: [react()],
  define: { __BUILD_INFO__: JSON.stringify(BUILD_INFO) },
  // relative asset paths: the backend serves the page at the root or under BASE_PATH (<base href>)
  base: './',
  build: { outDir: 'dist', sourcemap: false },
  server: {
    port: 5173,
    proxy: {
      '/upload': 'http://localhost:3000',
      '/api': 'http://localhost:3000',
      '/ws': { target: 'ws://localhost:3000', ws: true },
    },
  },
});
