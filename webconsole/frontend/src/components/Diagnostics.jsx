import { useEffect, useRef } from 'react';
import { useControlSocket } from '../context/ControlSocket.jsx';
import { usePanel } from '../layout/PanelContext.js';
import Widget from './Widget.jsx';

/**
 * Diagnose: Warnungen und Fehler der Renode-Modelle, vor allem Fehlkonfigurationen von Registern
 * (Takt nicht freigegeben, DEN vergessen, offener Eingang, falsche Baudrate, ...).
 * Auf dem Board würde das Programm in diesen Fällen still nicht funktionieren – hier steht, warum.
 * Kommt eine neue Meldung, klappt das Panel von selbst auf.
 */
export default function Diagnostics() {
  const { diagnostics: all, send } = useControlSocket();
  const { expand } = usePanel();
  // "debugger": accesses made by the debugger (IDE/GDB) while it held the CPU – not the program's fault
  const diagnostics = all.filter((d) => d.level !== 'debugger');
  const byDebugger = all.filter((d) => d.level === 'debugger');
  const errors = diagnostics.filter((d) => d.level === 'error').length;
  const prev = useRef(0);

  useEffect(() => {
    if (diagnostics.length > prev.current) expand();
    prev.current = diagnostics.length;
  }, [diagnostics.length, expand]);

  const level = errors ? 'error' : diagnostics.length ? 'warning' : 'ok';
  return (
    <Widget
      title="Diagnostics"
      className={`diag diag-${level}`}
      subtitle={diagnostics.length ? 'on the real board the program would not behave as intended' : undefined}
      badge={
        diagnostics.length > 0 && (
          <span className={`count-badge ${level}`}>
            {diagnostics.length}
            {errors ? ` · ${errors} error${errors === 1 ? '' : 's'}` : ''}
          </span>
        )
      }
      actions={
        all.length > 0 && (
          <button className="btn small" onClick={() => send({ type: 'clearDiagnostics' })}>
            Clear
          </button>
        )
      }
    >
      {diagnostics.length ? (
        <ul className="diag-list">
          {diagnostics.map((d) => (
            <li key={d.level + d.message} className={d.level}>
              <span className="diag-level">{d.level === 'error' ? 'Error' : 'Warning'}</span>
              <span className="diag-msg">{d.message}</span>
              {d.count > 1 && <span className="diag-count">×{d.count}</span>}
            </li>
          ))}
        </ul>
      ) : (
        <div className="meta">No configuration errors reported.</div>
      )}
      {byDebugger.length > 0 && (
        <details className="diag-debugger">
          <summary
            title="While the debugger holds the CPU, its views (variables, memory, peripheral registers) read registers – often byte by byte. Renode reports these reads; they are not caused by the program."
          >
            {byDebugger.reduce((n, d) => n + d.count, 0)} access warning(s) caused by the debugger (not by the
            program)
          </summary>
          <ul className="diag-list">
            {byDebugger.map((d) => (
              <li key={d.level + d.message} className="debugger">
                <span className="diag-level">Debugger</span>
                <span className="diag-msg">{d.message}</span>
                {d.count > 1 && <span className="diag-count">×{d.count}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Widget>
  );
}
