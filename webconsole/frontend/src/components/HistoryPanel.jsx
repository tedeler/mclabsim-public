import { useCallback, useEffect, useState } from 'react';
import {
  fetchHistoryProjects,
  fetchHistoryDeleted,
  fetchHistoryDiff,
  fetchHistoryLog,
  restoreFromHistory,
  saveSnapshotNow,
} from '../api.js';

/** Time as the student reads it: today only the clock, otherwise with the date */
export function when(ms) {
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return today ? t : `${d.toLocaleDateString([], { day: '2-digit', month: '2-digit' })} ${t}`;
}

const STATUS = { A: ['new', 'added'], M: ['changed', 'modified'], D: ['deleted', 'deleted'] };
const fileName = (p) => p.split('/').slice(1).join('/');

/**
 * History of a project: every snapshot (automatic every few seconds, at Build & load, before and after
 * a restore), what changed, compare with the current file, restore a file or the whole project, and
 * the deleted files. Restoring never loses anything: the current state is saved first, and the
 * notice after a restore offers "Undo".
 */
export default function HistoryPanel({ project: initialProject, onClose, onRestored }) {
  // any project that was ever saved – also one whose folder was deleted
  const [project, setProject] = useState(initialProject || '');
  const [projects, setProjects] = useState([]);
  useEffect(() => {
    if (initialProject) setProject(initialProject);
  }, [initialProject]);
  useEffect(() => {
    const load = () =>
      fetchHistoryProjects()
        .then((list) => {
          setProjects(list);
          setProject((cur) => cur || list.find((p) => p.exists)?.name || list[0]?.name || '');
        })
        .catch(() => {});
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, []);
  const gone = projects.find((p) => p.name === project && !p.exists);
  const [log, setLog] = useState(null);
  const [deleted, setDeleted] = useState([]);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(null); // rev of the expanded snapshot
  const [diff, setDiff] = useState(null); // { rev, path, label, text, loading }
  const [confirm, setConfirm] = useState(null); // { rev, path?, label, what } – label: "of 14:02:11" / "before 14:02:11"
  const [notice, setNotice] = useState(null); // { text, undo?: { rev, path?, project? } }
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    if (!project) return Promise.resolve();
    return Promise.all([fetchHistoryLog(project), fetchHistoryDeleted(project)])
      .then(([l, d]) => {
        setLog(l);
        setDeleted(d);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, [project]);

  useEffect(() => {
    setLog(null);
    setOpen(null);
    setDiff(null);
    setConfirm(null);
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (confirm) setConfirm(null);
      else if (diff) setDiff(null);
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [confirm, diff, onClose]);

  const showDiff = async (rev, path, label) => {
    setDiff({ rev, path, label, text: '', loading: true });
    try {
      const r = await fetchHistoryDiff(rev, path);
      setDiff({ rev, path, label, text: r.diff, loading: false });
    } catch (e) {
      setDiff({ rev, path, label, text: '', error: e.message, loading: false });
    }
  };

  const doRestore = async ({ rev, path, label }) => {
    setBusy(true);
    setConfirm(null);
    try {
      const r = await restoreFromHistory(path ? { rev, path, whenText: label } : { rev, project, whenText: label });
      const what = path ? fileName(path) : `the project ${project}`;
      setNotice({
        text: `Restored ${what} (state ${label}).${r.removed ? ` ${r.removed} newer file(s) removed.` : ''}`,
        undo: { rev: r.before, path },
      });
      setDiff(null);
      await load();
      onRestored?.(project);
    } catch (e) {
      setNotice({ text: `Restore failed: ${e.message}`, error: true });
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    const u = notice?.undo;
    if (!u) return;
    setBusy(true);
    try {
      await restoreFromHistory(u.path ? { rev: u.rev, path: u.path, whenText: 'before the restore' } : { rev: u.rev, project, whenText: 'before the restore' });
      setNotice({ text: 'Undone – the state before the restore is back.' });
      await load();
    } catch (e) {
      setNotice({ text: `Undo failed: ${e.message}`, error: true });
    } finally {
      setBusy(false);
    }
  };

  const saveNow = async () => {
    try {
      const r = await saveSnapshotNow();
      setNotice({ text: r.changed ? 'Saved.' : 'Nothing changed since the last snapshot – it is already saved.' });
      load();
    } catch (e) {
      setNotice({ text: e.message, error: true });
    }
  };

  return (
    <aside className="hist" aria-label={`History of ${project}`}>
      <header className="hist-head">
        <div>
          <h3>
            History of{' '}
            <select className="hist-project-sel" value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
              {!projects.some((p) => p.name === project) && project && <option value={project}>{project}</option>}
              {projects.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                  {p.exists ? '' : ' (deleted)'}
                </option>
              ))}
            </select>
          </h3>
          <span className="hist-sub">saved automatically every few seconds – nothing is ever lost</span>
        </div>
        <button className="btn small" onClick={saveNow} title="Save a snapshot now">
          Save now
        </button>
        <button className="message-close" onClick={onClose} aria-label="Close history" title="Close (Esc)">
          ×
        </button>
      </header>

      {notice && (
        <div className={`hist-notice ${notice.error ? 'err' : ''}`} role="status">
          <span>{notice.text}</span>
          {notice.undo && (
            <button className="btn small" onClick={undo} disabled={busy}>
              Undo
            </button>
          )}
          <button className="message-close" onClick={() => setNotice(null)} aria-label="Close">
            ×
          </button>
        </div>
      )}

      {confirm && (
        <div className="hist-confirm" role="alertdialog" aria-label="Confirm restore">
          <p>
            Restore <b>{confirm.what}</b> to the state <b>{confirm.label}</b>?
          </p>
          <p className="muted">
            Your current version is saved first – you can go back to it at any time (Undo, or in this list).
            {!confirm.path && ' Files that did not exist then are removed from the project.'}
          </p>
          <div className="hist-actions">
            <button className="btn primary small" onClick={() => doRestore(confirm)} disabled={busy} autoFocus>
              Restore
            </button>
            <button className="btn small ghost" onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {diff ? (
        <div className="hist-diff">
          <div className="hist-diff-head">
            <button className="btn small ghost" onClick={() => setDiff(null)}>
              ← Back
            </button>
            <span className="hist-diff-title">
              {fileName(diff.path)} · {diff.label} → now
            </span>
            <button
              className="btn small primary"
              onClick={() => setConfirm({ rev: diff.rev, path: diff.path, label: diff.label, what: fileName(diff.path) })}
              disabled={busy}
            >
              Restore this version
            </button>
          </div>
          {diff.loading ? (
            <p className="muted">Loading …</p>
          ) : diff.error ? (
            <p className="hist-err">{diff.error}</p>
          ) : !diff.text.trim() ? (
            <p className="muted">No difference – the current file is the same as in this snapshot.</p>
          ) : (
            <pre className="hist-diff-text">
              {diff.text.split('\n').map((l, i) => (
                <span
                  key={i}
                  className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}
                >
                  {l}
                  {'\n'}
                </span>
              ))}
            </pre>
          )}
          <p className="muted hist-legend">
            <span className="del">− red</span> = only in the snapshot, <span className="add">+ green</span> = only now
          </p>
        </div>
      ) : (
        <div className="hist-body">
          {error && <p className="hist-err">History not reachable: {error}</p>}
          {gone && (
            <p className="hist-gone">
              The folder <b>{project}</b> was deleted. Open the latest snapshot below and choose
              <i> Restore the whole project</i> to get it back.
            </p>
          )}

          {deleted.length > 0 && (
            <section className="hist-section">
              <h4>Deleted files</h4>
              {deleted.map((d) => (
                <div key={d.path} className="hist-deleted">
                  <span className="hist-file" title={d.path}>
                    {fileName(d.path)}
                  </span>
                  <span className="muted">deleted {when(d.time)}</span>
                  <button className="btn small" onClick={() => showDiff(d.rev, d.path, `before ${when(d.time)}`)}>
                    Show
                  </button>
                  <button
                    className="btn small primary"
                    onClick={() => setConfirm({ rev: d.rev, path: d.path, label: `before ${when(d.time)}`, what: fileName(d.path) })}
                    disabled={busy}
                  >
                    Restore
                  </button>
                </div>
              ))}
            </section>
          )}

          <section className="hist-section">
            <h4>Snapshots</h4>
            {!log && !error && <p className="muted">Loading …</p>}
            {log && !log.length && <p className="muted">No snapshot of this project yet – it is saved a few seconds after the first change.</p>}
            <ol className="hist-list">
              {log?.map((e, i) => {
                const isOpen = open === e.rev;
                return (
                  <li key={e.rev} className={`hist-item ${isOpen ? 'open' : ''}`}>
                    <button className="hist-row" onClick={() => setOpen(isOpen ? null : e.rev)} aria-expanded={isOpen}>
                      <span className="hist-time">{when(e.time)}</span>
                      <span title={e.label} className={`hist-label ${/error/.test(e.label) ? 'err' : /ok$/.test(e.label) ? 'ok' : /Restor/.test(e.label) ? 'restore' : ''}`}>
                        {e.label}
                        {i === 0 && <span className="hist-now"> · latest</span>}
                      </span>
                      <span className="hist-count">
                        {e.changes.length} file{e.changes.length === 1 ? '' : 's'}
                      </span>
                    </button>
                    {isOpen && (
                      <div className="hist-detail">
                        {e.changes.map((c) => {
                          const before = `before ${when(e.time)}`;
                          return (
                            <div key={c.path} className="hist-change">
                              <span className={`hist-st st-${c.status}`} title={STATUS[c.status]?.[1]}>
                                {STATUS[c.status]?.[0] || c.status}
                              </span>
                              <span className="hist-file" title={c.path}>
                                {fileName(c.path)}
                              </span>
                              {/* the version BEFORE this change – that is what you want back after an accident */}
                              {c.status !== 'A' && e.parent && (
                                <>
                                  <button
                                    className="btn small"
                                    onClick={() => showDiff(e.parent, c.path, before)}
                                    title="Compare the version before this change with the current file"
                                  >
                                    Show before
                                  </button>
                                  <button
                                    className="btn small"
                                    onClick={() => setConfirm({ rev: e.parent, path: c.path, label: before, what: fileName(c.path) })}
                                    disabled={busy}
                                    title="Restore the version before this change"
                                  >
                                    Restore before
                                  </button>
                                </>
                              )}
                            </div>
                          );
                        })}
                        <div className="hist-entry-actions">
                          {i === 0 && e.parent && (
                            <button
                              className="btn small primary"
                              onClick={() => setConfirm({ rev: e.parent, label: `before ${when(e.time)}`, what: `the whole project ${project}` })}
                              disabled={busy}
                            >
                              ↶ Undo this change (whole project)
                            </button>
                          )}
                          {i > 0 && (
                            <button
                              className="btn small"
                              onClick={() => setConfirm({ rev: e.rev, label: `of ${when(e.time)}`, what: `the whole project ${project}` })}
                              disabled={busy}
                            >
                              ↺ Restore the whole project to this state
                            </button>
                          )}
                          {i === 0 && <span className="muted">This is the current state.</span>}
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          </section>
        </div>
      )}
    </aside>
  );
}
