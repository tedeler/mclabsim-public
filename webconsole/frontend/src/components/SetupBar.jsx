import { useEffect, useRef, useState } from 'react';
import { fetchExperiments, saveFirmwareName, startSolution, stopSimulation, uploadElf } from '../api.js';
import AboutDialog from './AboutDialog.jsx';
import AppLogo from './AppLogo.jsx';
import hawLogo from '../assets/haw-logo.png';
import { SPLIT_MIN_PX, openWindow } from '../layout/views.js';

/** Simulator | IDE, and "side by side" (only in a wide window) */
function ViewSwitch({ views }) {
  const { mode, split, wide, splitChosen } = views;
  const NAMES = { ide: 'IDE', sim: 'Simulator' };
  // window with only one view (?view=…): say so, and offer the other view in its own window
  if (views.single) {
    const other = views.single === 'ide' ? 'sim' : 'ide';
    return (
      <div className="view-switch" role="group" aria-label="View">
        <span className="view-own" title="This window shows only this view">
          {NAMES[views.single]} window
        </span>
        <button
          type="button"
          className="btn small win-btn"
          onClick={() => openWindow(other)}
          title={`Show the ${NAMES[other].toLowerCase()} (its own window)`}
        >
          ⧉ {NAMES[other]}
        </button>
      </div>
    );
  }
  // normal window: the IDE (or, while the IDE is shown, the simulator) moves into a window of its own
  const other = mode === 'ide' ? 'sim' : 'ide';
  const detach = () => {
    const keep = other === 'ide' ? 'sim' : 'ide';
    if (openWindow(other, keep)) views.setTab(keep);
  };
  return (
    <div className="view-switch" role="group" aria-label="View">
      <div className="seg">
        <button
          type="button"
          className={mode === 'sim' || split ? 'on' : ''}
          aria-pressed={mode === 'sim'}
          onClick={() => views.setTab('sim')}
          title="Simulator: board, terminals, oscilloscope"
        >
          Simulator
        </button>
        <button
          type="button"
          className={mode === 'ide' || split ? 'on' : ''}
          aria-pressed={mode === 'ide'}
          onClick={() => views.setTab('ide')}
          title="IDE: write, build and debug your own firmware"
        >
          IDE
        </button>
      </div>
      <button
        type="button"
        className={`btn small split-btn ${split ? 'on' : ''}`}
        aria-pressed={split}
        disabled={!wide}
        onClick={() => views.setSplit(!splitChosen)}
        title={
          wide
            ? split
              ? 'Back to one view'
              : 'Editor and simulator side by side'
            : `Side by side needs a window at least ${SPLIT_MIN_PX} px wide`
        }
      >
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
          <rect x="0.75" y="0.75" width="14.5" height="10.5" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <line x1="8" y1="1" x2="8" y2="11" stroke="currentColor" strokeWidth="1.5" />
        </svg>
        <span className="split-label">Side by side</span>
      </button>
      <button
        type="button"
        className="btn small win-btn"
        onClick={detach}
        title={`Open the ${NAMES[other].toLowerCase()} in a window of its own (e.g. on a second screen)`}
      >
        ⧉<span className="split-label"> {NAMES[other]} in own window</span>
      </button>
    </div>
  );
}

/**
 * Kopfzeile: Versuchsauswahl, ELF-Upload, Start/Stop. Die Auswahl gehört der App (selectedId):
 * Sie zeigt die Bedienelemente des gewählten Versuchs sofort, auch ohne Firmware.
 */
export default function SetupBar({ running, activeId, selectedId, onSelect, onListLoaded, onStarted, onStopped, views }) {
  const [experiments, setExperiments] = useState([]);
  const experimentId = selectedId;
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const fileInput = useRef(null);
  const headerRef = useRef(null);
  // Mobil: Einstellungen einklappbar, nach dem Start eingeklappt (Platz für die Panels)
  const [open, setOpen] = useState(!running);
  const [about, setAbout] = useState(false);
  useEffect(() => setOpen(!running), [running]);

  // Höhe der Kopfzeile für Sprungziele (scroll-margin) und Auto-Scroll beim Verschieben
  useEffect(() => {
    const el = headerRef.current;
    const ro = new ResizeObserver(() =>
      document.documentElement.style.setProperty('--hdr-h', `${el.getBoundingClientRect().height}px`),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    fetchExperiments()
      .then((list) => {
        setExperiments(list);
        onListLoaded(list);
      })
      .catch((e) => setMessage({ kind: 'error', text: `Cannot load experiments: ${e.message}` }));
  }, [activeId, onListLoaded]);

  const start = async () => {
    if (!experimentId || !file) return;
    setBusy(true);
    setMessage({ kind: 'info', text: 'Loading firmware & starting Renode …' });
    try {
      const res = await uploadElf(experimentId, file);
      setMessage({ kind: 'ok', text: `"${res.experiment.title}" is running` });
      onStarted(res.experiment, false);
    } catch (e) {
      setMessage({ kind: 'error', text: e.message, log: e.log });
    } finally {
      setBusy(false);
    }
  };

  // Musterlösung zum Vergleich: zeigt, wie sich das fertige Programm verhalten soll
  const selected = experiments.find((x) => x.id === experimentId);
  const solution = selected?.solution;
  const startReference = async () => {
    if (!experimentId) return;
    setBusy(true);
    setMessage({ kind: 'info', text: 'Starting reference solution …' });
    try {
      const res = await startSolution(experimentId);
      setMessage({ kind: 'ok', text: `"${res.experiment.title}" is running with the reference solution` });
      onStarted(res.experiment, true);
    } catch (e) {
      setMessage({ kind: 'error', text: e.message, log: e.log });
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      await stopSimulation();
      setMessage({ kind: 'info', text: 'Simulation stopped' });
      onStopped();
    } catch (e) {
      setMessage({ kind: 'error', text: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <header className={`setup-bar ${open ? 'open' : 'closed'}`} ref={headerRef}>
      <AboutDialog open={about} onClose={() => setAbout(false)} />
      <div className="setup-top">
        <div className="brand" title="Renode4MC-HAW">
          <button type="button" className="brand-logo" onClick={() => setAbout(true)} title="About this web console">
            <img src={hawLogo} alt="HAW Hamburg – About this web console" />
          </button>
          <AppLogo size={22} />
          <span className="brand-name">
            Renode4MC<span className="brand-long">-HAW</span>
          </span>
        </div>
        {views && <ViewSwitch views={views} />}
        <div id="hdr-status" className="hdr-status" />
        <button
          type="button"
          className="btn small setup-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          title="Experiment, firmware, start/stop"
        >
          {open ? 'Setup ▴' : 'Setup ▾'}
        </button>
      </div>

      <div className="setup-form">
        <label className="field">
          <span>Experiment</span>
          <select value={experimentId} onChange={(e) => onSelect(e.target.value)} disabled={busy}>
            {experiments.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>Firmware (.out / .elf)</span>
          <input
            ref={fileInput}
            type="file"
            accept=".out,.elf,.axf"
            disabled={busy}
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null;
              setFile(f);
              // Dateiname ans Backend melden – Anzeige in der Simulation (Idle/GDB: per "load" geladen)
              if (f) saveFirmwareName(f.name).catch(() => {});
            }}
          />
        </label>

        <div className="actions">
          <button className="btn primary" onClick={start} disabled={busy || !file || !experimentId}>
            {busy ? 'Please wait …' : running && activeId === experimentId ? 'Restart' : 'Start'}
          </button>
          {solution && (
            <button
              className="btn"
              onClick={startReference}
              disabled={busy || !solution.available}
              title={
                solution.available
                  ? `${solution.label}: for comparison – shows how the finished program behaves`
                  : 'Reference solution not built (tools/build-solutions.sh)'
              }
            >
              Reference solution
            </button>
          )}
          {running && (
            <button className="btn" onClick={stop} disabled={busy}>
              Stop
            </button>
          )}
        </div>

        {message && (
          <div className={`message ${message.kind}`} title={message.text}>
            <span className="message-text">{message.text}</span>
            {message.log?.length > 0 && (
              <details>
                <summary>Renode log</summary>
                <pre>{message.log.join('\n')}</pre>
              </details>
            )}
            <button
              type="button"
              className="message-close"
              onClick={() => setMessage(null)}
              aria-label="Close message"
            >
              ×
            </button>
          </div>
        )}
      </div>

      <div id="hdr-tools" className="hdr-tools" />
    </header>
  );
}
