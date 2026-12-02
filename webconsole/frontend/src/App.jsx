import { useCallback, useEffect, useState } from 'react';
import SetupBar from './components/SetupBar.jsx';
import ControlPanel from './components/ControlPanel.jsx';
import IdeView from './components/IdeView.jsx';
import { fetchExperiment, fetchStatus } from './api.js';
import { GdbContext } from './context/AppStatus.js';
import { useViews } from './layout/views.js';
import { useSharedSelection } from './context/sharedSelection.js';

/**
 * Ablauf: Versuch wählen -> Bedienelemente erscheinen sofort als Vorschau (ohne Firmware, ohne
 * Verbindung) -> Start -> dieselben Widgets verbinden sich mit der Simulation.
 *
 * running = Versuch, der im Backend läuft ({ experiment, solution }), selectedId = Auswahl.
 * session = was das Bedienfeld zeigt: { experiment, live, solution, terminal, key }.
 * key erzwingt ein frisches Bedienfeld (neue Sockets, leere Widgets); Vorschau -> Start desselben
 * Versuchs behält den key, damit Einstellungen der Vorschau (Abstand, Frequenz, Terminal) bleiben.
 */
export default function App() {
  const [running, setRunning] = useState(null);
  // ?experiment=<id> preselects an experiment (the platform opens a session for an assignment)
  const [selectedId, setSelectedId] = useState(() => {
    try {
      const id = new URLSearchParams(window.location.search).get('experiment') || '';
      return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : '';
    } catch {
      return '';
    }
  });
  const [statusKnown, setStatusKnown] = useState(false);
  const [session, setSession] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  // Idle-Simulation läuft (keine Versuch attached, aber eine GDB-Verbindung hat sie gestartet)
  const [simIdle, setSimIdle] = useState(false);
  const [gdb, setGdb] = useState(null);
  // Simulator | IDE (tabs) or side by side, see layout/views.js
  const views = useViews();
  // same experiment selection in all windows of this browser (IDE and simulator in separate windows)
  const announce = useSharedSelection(selectedId, setSelectedId);
  const select = useCallback(
    (id) => {
      setSelectedId(id);
      announce(id);
    },
    [announce],
  );

  useEffect(() => {
    const poll = () =>
      fetchStatus(selectedId || undefined)
        .then((s) => {
          setGdb(s.gdb || null);
          if (s.running && s.experiment) {
            // only a real change: a new object at every poll would rebuild the preview of another
            // selected experiment every 2 s (header changes height -> the editor beside it jumps)
            setRunning((cur) =>
              cur && cur.experiment.id === s.experiment.id && cur.solution === !!s.solution
                ? cur
                : { experiment: s.experiment, solution: !!s.solution },
            );
            setSelectedId((cur) => cur || s.experiment.id);
            setSimIdle(false);
          } else {
            setRunning(null);
            setSimIdle(!!(s.gdb && s.gdb.emulationStarted));
          }
        })
        .catch(() => {})
        .finally(() => setStatusKnown(true));
    poll();
    const t = setInterval(poll, 2000);
    return () => clearInterval(t);
  }, [selectedId]);

  // Erste Auswahl, wenn nichts läuft: erster Versuch der Liste
  const onListLoaded = useCallback(
    (list) => setSelectedId((cur) => cur || (list.length ? list[0].id : '')),
    [],
  );

  // Auswahl -> laufender Versuch (live) oder Vorschau
  useEffect(() => {
    if (!statusKnown || !selectedId) return undefined;
    setPreviewError(null);
    if (running && running.experiment.id === selectedId) {
      setSession((s) =>
        s && s.live && s.experiment.id === selectedId
          ? s
          : { experiment: running.experiment, live: true, solution: running.solution, key: Date.now() },
      );
      return undefined;
    }
    // preview of this experiment already shown: keep it (widgets, terminal content, settings)
    if (session && !session.live && session.experiment.id === selectedId) return undefined;
    let cancelled = false;
    fetchExperiment(selectedId)
      .then((r) => {
        if (cancelled) return;
        setSession({ experiment: r.experiment, terminal: r.terminal, live: false, solution: false, key: Date.now() });
      })
      .catch((e) => {
        if (cancelled) return;
        setSession(null);
        setPreviewError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [statusKnown, selectedId, running]);

  const onStarted = (experiment, solution) => {
    setRunning({ experiment, solution: !!solution });
    select(experiment.id);
    setSession((s) => ({
      experiment,
      live: true,
      solution: !!solution,
      key: s && !s.live && s.experiment.id === experiment.id ? s.key : Date.now(),
    }));
  };

  // Stop: Bedienfeld bleibt als Vorschau des gewählten Versuchs stehen
  const onStopped = () => setRunning(null);

  const background = running && session && !session.live ? running.experiment.title : null;

  // Läuft die Idle-Simulation (per GDB-Verbindung gestartet) und kein Versuch, ändert sich das
  // Layout nicht: der gewählte Versuch bleibt stehen (Vorschau bzw. laufend). Nur der Control-
  // Socket verbindet sich zusätzlich (watchOnly), damit die Simulations-Anzeige die Daten der
  // Idle-Simulation bekommt; die Bedien-Widgets bleiben im Vorschau-Modus.
  const watchOnly = simIdle && !running;

  const simContent = session ? (
    <ControlPanel
      key={session.key}
      experiment={session.experiment}
      solution={session.solution}
      live={session.live}
      terminal={session.terminal}
      background={background}
      watchOnly={watchOnly}
    />
  ) : (
    <div className="placeholder">
      {previewError ? (
        <>Cannot load experiment: {previewError}</>
      ) : (
        <>
          Choose an experiment, upload the <code>.out</code> file built by CCS or <code>make</code>, and click{' '}
          <b>Start</b> – or write your own firmware in the <b>IDE</b>.
        </>
      )}
    </div>
  );

  const { mode, split, ratio } = views;
  return (
    <GdbContext.Provider value={gdb}>
      <div className={`app view-${mode}`}>
        <SetupBar
          running={!!running}
          activeId={running?.experiment.id}
          selectedId={selectedId}
          onSelect={select}
          onListLoaded={onListLoaded}
          onStarted={onStarted}
          onStopped={onStopped}
          views={views}
        />
        <div className={`views ${split ? 'split' : 'tabs'}`} ref={views.containerRef}>
          {views.ideMounted && views.single !== 'sim' && (
            <section
              className={`view-pane ide-pane ${mode === 'sim' ? 'hidden' : ''}`}
              style={split ? { flexBasis: `${ratio * 100}%` } : undefined}
              aria-label="IDE"
            >
              <IdeView
                targetId={selectedId}
                targetTitle={session?.experiment.title}
                onLoaded={(exp) => onStarted(exp, false)}
                showSim={split || views.single ? null : () => views.setTab('sim')}
              />
            </section>
          )}
          {split && (
            <div
              className="view-divider"
              role="separator"
              aria-orientation="vertical"
              aria-label="Drag to change the width of editor and simulator"
              title="Drag: width of editor and simulator · double-click: half and half"
              onPointerDown={views.startResize}
              onDoubleClick={() => views.setRatio(0.5)}
            />
          )}
          {/* an IDE window of its own does not build the simulator at all (no sockets, no terminal) */}
          {views.single !== 'ide' && (
            <section className={`view-pane sim-pane ${mode === 'ide' ? 'hidden' : ''}`} aria-label="Simulator">
              {simContent}
            </section>
          )}
        </div>
      </div>
    </GdbContext.Provider>
  );
}
