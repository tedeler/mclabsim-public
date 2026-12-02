import { useCallback, useEffect, useRef, useState } from 'react';
import { buildAndLoad, createProject, fetchHistoryStatus, fetchIdeStatus, projectZipUrl, workspaceZipUrl } from '../api.js';
import HistoryPanel, { when } from './HistoryPanel.jsx';

/** "saved 12 s ago" – the students see that their work is backed up (and when it is not) */
function BackupState({ status, onOpen }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  if (!status) return null;
  if (!status.enabled) {
    return (
      <span className="backup off" title="No history service configured (HISTORY_URL) – work is not backed up automatically">
        ○ No history
      </span>
    );
  }
  if (!status.ok) {
    return (
      <button className="backup err" onClick={onOpen} title={status.error || 'History service not reachable'}>
        ⚠ Backup not working
      </button>
    );
  }
  const t = status.last?.time;
  const ago = t ? Math.max(0, Math.round((Date.now() - t) / 1000)) : null;
  const text = ago === null ? 'saved' : ago < 60 ? `saved ${ago} s ago` : `saved ${when(t)}`;
  return (
    <button className="backup ok" onClick={onOpen} title={`Every change is saved in the history (${status.count} snapshots). Click: history`}>
      ● {text}
    </button>
  );
}

const PROJECT_KEY = 'renode4mc.ide.project';
const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

function loadProject() {
  try {
    return window.localStorage.getItem(PROJECT_KEY) || '';
  } catch {
    return '';
  }
}

/**
 * IDE view: tool bar (project, Build & load, new project, ZIP) above OpenVSCode Server (iframe /ide/).
 * The editor itself has the same functions (Ctrl+Shift+B, F5, status bar buttons); the tool bar
 * shows the result where the simulator is.
 *
 * targetId/targetTitle: experiment selected in the web console (= where the firmware goes)
 * onLoaded(experiment): firmware is running; showSim: jump to the simulator (only in tab mode)
 */
export default function IdeView({ targetId, targetTitle, onLoaded, showSim }) {
  const [ide, setIde] = useState(null);
  const [error, setError] = useState(null);
  const [project, setProject] = useState(loadProject);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // { kind: ok|err|info, text, output }
  const [logOpen, setLogOpen] = useState(false);
  const [creating, setCreating] = useState(null); // name being typed, null = closed
  const [frameKey, setFrameKey] = useState(0);
  const [backup, setBackup] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const nameInput = useRef(null);

  const refresh = useCallback(
    () =>
      fetchIdeStatus()
        .then((s) => {
          setIde(s);
          setError(null);
          return s;
        })
        .catch((e) => setError(e.message)),
    [],
  );

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    const poll = () =>
      fetchHistoryStatus()
        .then(setBackup)
        .catch((e) => setBackup({ enabled: true, ok: false, error: e.message }));
    poll();
    const t = setInterval(poll, 5000);
    return () => clearInterval(t);
  }, []);

  // chosen project must exist; otherwise the most recently changed one
  const projects = ide?.projects ?? [];
  const current = projects.some((p) => p.name === project) ? project : projects[0]?.name || '';
  const buildable = projects.find((p) => p.name === current)?.buildable !== false;
  useEffect(() => {
    try {
      if (current) window.localStorage.setItem(PROJECT_KEY, current);
    } catch {
      /* no storage */
    }
  }, [current]);

  useEffect(() => {
    if (creating !== null) nameInput.current?.focus();
  }, [creating]);

  const run = async () => {
    if (!current) return;
    setBusy(true);
    setLogOpen(false);
    setResult({ kind: 'info', text: `Building ${current} …` });
    try {
      const r = await buildAndLoad(current, targetId);
      const title = r.experiment?.title || targetTitle;
      setResult({ kind: 'ok', text: `Running in “${title}”`, output: r.output });
      if (r.experiment) onLoaded?.(r.experiment);
    } catch (e) {
      setResult({ kind: 'err', text: e.message, output: e.output });
      setLogOpen(!!e.output);
    } finally {
      setBusy(false);
    }
  };

  const nameError =
    creating && !NAME_RE.test(creating)
      ? 'Letters, digits, _ and -, starting with a letter'
      : creating && projects.some((p) => p.name === creating)
        ? 'This project already exists'
        : null;

  const create = async (e) => {
    e.preventDefault();
    if (!creating || nameError) return;
    try {
      const r = await createProject(creating);
      setProject(r.name);
      setCreating(null);
      setResult({ kind: 'info', text: `Project “${r.name}” created – find it in the explorer on the left` });
      refresh();
    } catch (err) {
      setResult({ kind: 'err', text: err.message });
    }
  };

  if (error && !ide) {
    return <div className="ide-unavailable">Cannot reach the web console: {error}</div>;
  }
  if (ide && !ide.available) {
    return (
      <div className="ide-unavailable">
        <h3>The IDE is not part of this installation</h3>
        <p>
          Start the web console with Docker (<code>./StartDocker.sh</code> or <code>StartDocker.bat</code>) – the
          image contains the editor, the compiler and the debugger.
        </p>
        <p className="muted">
          Without Docker: set <code>IDE_BIN</code> to OpenVSCode Server, see <code>docs/IDE.md</code>.
        </p>
      </div>
    );
  }

  return (
    <div className="ide">
      <div className="ide-bar" role="toolbar" aria-label="Project">
        <label className="field ide-field">
          <span className="ide-label">Project</span>
          <select value={current} onChange={(e) => setProject(e.target.value)} disabled={busy || !projects.length}>
            {!projects.length && <option value="">no project yet</option>}
            {projects.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
                {p.buildable === false ? ' (no Makefile)' : ''}
              </option>
            ))}
          </select>
        </label>
        <button
          className="btn primary"
          onClick={run}
          disabled={busy || !current || !targetId || !buildable}
          title={
            !buildable
              ? `${current} has no Makefile – restore it from the History (🕘)`
              : targetId
                ? `Build ${current} and start it in “${targetTitle}”`
                : 'Choose an experiment first'
          }
        >
          {busy ? 'Building …' : '▶ Build & load'}
        </button>
        <span className="ide-target" title="Experiment selected in the web console – the firmware is started there">
          → {targetTitle || 'no experiment selected'}
        </span>

        <span className="ide-sep" />

        <BackupState status={backup} onOpen={() => setHistoryOpen(true)} />
        {backup?.enabled && (
          <button
            className={`btn small ${historyOpen ? 'on' : ''}`}
            onClick={() => setHistoryOpen(!historyOpen)}
            title="History: earlier versions, deleted files, restore"
            aria-pressed={historyOpen}
          >
            🕘 History
          </button>
        )}

        {creating === null ? (
          <button className="btn small" onClick={() => setCreating('')} title="New project from the template (blinking LED)">
            + New project
          </button>
        ) : (
          <form className="ide-new" onSubmit={create}>
            <input
              ref={nameInput}
              value={creating}
              placeholder="project_name"
              aria-label="Name of the new project"
              aria-invalid={!!nameError}
              onChange={(e) => setCreating(e.target.value.replace(/\s/g, '_'))}
              onKeyDown={(e) => e.key === 'Escape' && setCreating(null)}
              title={nameError || 'Enter = create, Esc = cancel'}
            />
            <button className="btn small primary" type="submit" disabled={!creating || !!nameError}>
              Create
            </button>
            <button className="btn small ghost" type="button" onClick={() => setCreating(null)}>
              Cancel
            </button>
            {nameError && <span className="ide-hint err">{nameError}</span>}
          </form>
        )}
        <a
          className={`btn small ${current ? '' : 'disabled'}`}
          href={current ? projectZipUrl(current) : undefined}
          download
          title={`Download ${current} as a ZIP file (sources only, without build results)`}
        >
          ⬇<span className="ide-zip-label">&nbsp;{current || 'Project'}.zip</span>
        </a>
        <a className="btn small ghost" href={workspaceZipUrl()} download title="Download all projects as one ZIP file">
          ⬇<span className="ide-zip-label">&nbsp;All projects</span>
        </a>

        <span className="ide-help" tabIndex={0} title="">
          ?
          <span className="ide-help-pop" role="tooltip">
            <b>In the editor</b>
            <br />
            <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> build &amp; load the project of the open file
            <br />
            <kbd>F5</kbd> build, load and debug – stops at <code>main()</code>
            <br />
            Files: right-click in the explorer (new, rename, delete). One folder with a <code>Makefile</code> = one
            project.
            {ide && !ide.svd && (
              <>
                <br />
                <span className="muted">Peripheral register view: TI SVD file not installed (docs/IDE.md).</span>
              </>
            )}
          </span>
        </span>
        <button
          className="btn small ghost ide-reload"
          onClick={() => setFrameKey((k) => k + 1)}
          title="Reload the editor (e.g. after a restart of the web console)"
        >
          ↻
        </button>
      </div>

      {result && (
        <div className={`ide-result ${result.kind}`} role="status">
          <span className="ide-result-text">
            {result.kind === 'ok' ? '✔ ' : result.kind === 'err' ? '✖ ' : ''}
            {result.text}
          </span>
          {result.kind === 'ok' && showSim && (
            <button className="btn small" onClick={showSim}>
              Show simulator
            </button>
          )}
          {result.output && (
            <button className="btn small ghost" onClick={() => setLogOpen(!logOpen)} aria-expanded={logOpen}>
              {logOpen ? 'Hide output' : 'Show output'}
            </button>
          )}
          <button className="message-close" onClick={() => setResult(null)} aria-label="Close">
            ×
          </button>
          {logOpen && result.output && <pre className="ide-log">{result.output}</pre>}
        </div>
      )}

      <div className="ide-main">
        {historyOpen && (
          <HistoryPanel
            project={current}
            onClose={() => setHistoryOpen(false)}
            onRestored={(name) => {
              setProject(name);
              refresh();
            }}
          />
        )}

        {ide ? (
          <iframe
            key={frameKey}
            className="ide-frame"
            title="Editor (OpenVSCode Server)"
            src={`${ide.url}?folder=${encodeURIComponent(ide.workspace)}`}
            allow="clipboard-read; clipboard-write"
          />
        ) : (
          <div className="ide-unavailable">Loading …</div>
        )}
      </div>
    </div>
  );
}
