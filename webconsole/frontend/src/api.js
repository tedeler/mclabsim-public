import { API_BASE } from './config.js';

async function json(res) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `HTTP ${res.status}`);
    err.log = body.log;
    throw err;
  }
  return body;
}

export const fetchExperiments = () => fetch(`${API_BASE}/api/experiments`).then(json);

/** Konfiguration eines Versuchs ohne Start: { experiment, terminal } */
export const fetchExperiment = (id) => fetch(`${API_BASE}/api/experiments/${encodeURIComponent(id)}`).then(json);

/** Nur den Dateinamen der gewählten Firmware merken (Anzeige in der Simulation, z. B. Idle-Maschine bei GDB-"load") */
export const saveFirmwareName = (name) =>
  fetch(`${API_BASE}/api/firmware-name`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  }).then(json);

/** Setting of UART device "id" of an experiment that is not running yet */
export const saveTerminal = (experimentId, id, baud, format) =>
  fetch(`${API_BASE}/api/terminal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ experiment_id: experimentId, id, baud, format }),
  }).then(json);

/** Status-Poll mit Timeout: die Seite darf beim Neuladen nie auf eine hängende Antwort warten.
 *  experimentId: aktuell gewählter Versuch – damit die Idle-Maschine (GDB) dessen UART/Elemente übernimmt */
export const fetchStatus = (experimentId) => {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  const q = experimentId ? `?experiment=${encodeURIComponent(experimentId)}` : '';
  return fetch(`${API_BASE}/api/status${q}`, { signal: ctrl.signal })
    .then(json)
    .finally(() => clearTimeout(t));
};

export const stopSimulation = () => fetch(`${API_BASE}/api/stop`, { method: 'POST' }).then(json);

/** POST /api/solution: Musterlösung des Versuchs starten */
export const startSolution = (experimentId) =>
  fetch(`${API_BASE}/api/solution`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ experiment_id: experimentId }),
  }).then(json);

/** POST /upload (multipart/form-data: experiment_id + file) */
export function uploadElf(experimentId, file) {
  const fd = new FormData();
  fd.append('experiment_id', experimentId);
  fd.append('file', file);
  return fetch(`${API_BASE}/upload`, { method: 'POST', body: fd }).then(json);
}

// ---------- IDE (docs/IDE.md) ----------
/** { available, running, url, workspace, projects: [{ name, mtime }], svd, gdbPort } */
export const fetchIdeStatus = () => fetch(`${API_BASE}/api/ide/status`).then(json);

export const createProject = (name) =>
  fetch(`${API_BASE}/api/ide/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  }).then(json);

/** Build and start in the selected experiment: { ok, output, experiment } (error: err.output) */
export const buildAndLoad = (project, experimentId) =>
  fetch(`${API_BASE}/api/ide/build-load`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project, experiment_id: experimentId }),
  }).then(async (res) => {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { output: body.output || '' });
    return body;
  });

export const projectZipUrl = (name) => `${API_BASE}/api/ide/projects/${encodeURIComponent(name)}/zip`;
export const workspaceZipUrl = () => `${API_BASE}/api/ide/zip`;

// ---------- History of the projects (docs/IDE.md, "History") ----------
const getJson = (p) => fetch(`${API_BASE}${p}`).then(json);
/** { enabled, ok, error, count, last: { rev, time, label } } */
export const fetchHistoryStatus = () => getJson('/api/history/status');
/** [{ rev, time, label, changes: [{ status: A|M|D, path }] }], newest first */
export const fetchHistoryLog = (project) => getJson(`/api/history/log?project=${encodeURIComponent(project)}`);
/** [{ name, exists }] – every project that was ever saved */
export const fetchHistoryProjects = () => getJson('/api/history/projects');
/** [{ path, rev, time }] – deleted files with their last version */
export const fetchHistoryDeleted = (project) => getJson(`/api/history/deleted?project=${encodeURIComponent(project)}`);
export const fetchHistoryDiff = (rev, path) =>
  getJson(`/api/history/diff?rev=${encodeURIComponent(rev)}&path=${encodeURIComponent(path)}`);
/** { rev, path } = one file, { rev, project } = whole project; -> { restored, removed, before } */
export const restoreFromHistory = (body) =>
  fetch(`${API_BASE}/api/history/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(json);
export const saveSnapshotNow = () => fetch(`${API_BASE}/api/history/snapshot`, { method: 'POST' }).then(json);
