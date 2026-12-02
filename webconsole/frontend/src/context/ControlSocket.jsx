import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CONTROL_WS_URL } from '../config.js';
import { saveTerminal } from '../api.js';
import { useReconnectingWebSocket } from '../hooks/useReconnectingWebSocket.js';

const ControlSocketContext = createContext(null);

/** Bedienhandlungen, die ohne laufende Simulation einen Hinweis auslösen (Abos/Anzeigen schweigen) */
const USER_ACTIONS = new Set(['button', 'keypad', 'reset', 'pause', 'continue', 'step', 'cpuStatsReset']);
export const NO_FIRMWARE_HINT = 'No firmware loaded – choose a file and click Start';

/** Hinweis im watchOnly-Modus (Idle-Simulation, per GDB-Verbindung gestartet) */
export const IDLE_GDB_HINT = 'Idle simulation (started via GDB) – controls are disabled here';

/** Nachrichten, die auch im watchOnly-Modus (Idle-Simulation per GDB) an den Backend durchgehen
 * dürfen: Hardware-Interaktion, die die GDB-Sitzung nicht stört – GPIO-Taster, Reset, Oszi-Abos,
 * Einstellung der UART-Geräte (die Zeichen selbst laufen über den UART-Kanal des Geräts),
 * Diagnostics-Clear. CPU-Steuerung (pause/continue/step/...) und Element-Modelle, die es in der
 * Idle-Maschine nicht gibt (keypad/sensor/pendulum), bleiben gesperrt. */
const WATCH_MESSAGES = new Set(['watch', 'uartconfig', 'clearDiagnostics', 'button', 'reset', 'scope', 'subscribe']);

function decodeFrame(msg) {
  const bin = atob(msg.data);
  const data = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
  return { width: msg.width, height: msg.height, on: msg.on, invert: msg.invert, data };
}

/** Pendeldisplay: { columns, periodUs, phase, leds, lr, rl } – lr/rl je ein Byte pro Spalte, Bit n = LED n */
function decodePendulum(msg) {
  const bin = atob(msg.data);
  const n = msg.columns;
  const lr = new Uint8Array(n);
  const rl = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    lr[i] = bin.charCodeAt(i);
    rl[i] = bin.charCodeAt(n + i);
  }
  return { columns: n, periodUs: msg.periodUs, phase: msg.phase, leds: msg.leds, lr, rl };
}

function base64ToBytes(b64) {
  const bin = atob(b64 || '');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Diagnose-Liste: gleiche Meldung -> Zähler aktualisieren */
function mergeDiag(list, d) {
  const i = list.findIndex((x) => x.message === d.message && x.level === d.level);
  if (i < 0) return [...list, { level: d.level, message: d.message, count: d.count ?? 1 }].slice(-100);
  const next = [...list];
  next[i] = { ...next[i], count: d.count ?? next[i].count + 1 };
  return next;
}

/**
 * Stellt den Control-WebSocket (Renode-Monitor-Bridge) allen Widgets zur Verfügung.
 * LED-Zustände liegen im React-State; Framebuffer werden an Subscriber
 * durchgereicht (ohne Re-Render des gesamten Panels).
 *
 * live = false: Vorschau des Versuchs ohne Firmware. Kein WebSocket; Widgets sind bedienbar
 * (Schieberegler, Terminal-Einstellung), Bedienhandlungen wie Taster melden nur einen Hinweis.
 * Wird live true, verbindet sich der Socket, und die Widgets senden ihren Stand (Abstand,
 * Pendelfrequenz, Oszi-Kanäle) wie nach jedem Verbindungsaufbau.
 *
 * watchOnly = true: der Socket verbindet sich trotzdem (z. B. Idle-Simulation, die eine
 * GDB-Verbindung gestartet hat), aber die Widgets bleiben im Vorschau-Modus – die
 * Simulations-Anzeige bekommt die Daten, Bedienhandlungen melden weiterhin nur einen Hinweis.
 */
export function ControlSocketProvider({ children, live = true, watchOnly = false, experimentId = null, terminal = null }) {
  const [leds, setLeds] = useState({});
  const [ledLevels, setLedLevels] = useState({});   // Helligkeit 0..1 bei PWM (sonst fehlt der Eintrag)
  const [renodeState, setRenodeState] = useState(live ? 'unknown' : 'preview');
  const [lastError, setLastError] = useState(null);
  const [uartConfig, setUartConfig] = useState(live ? null : terminal);
  const signalListeners = useRef(new Set());
  const messageListeners = useRef(new Set());
  const frameListeners = useRef(new Set());
  const lastFrame = useRef(null);
  const pendulumListeners = useRef(new Set());
  const pendulumEventListeners = useRef(new Set());
  const lastPendulum = useRef(null);
  const [bcd, setBcd] = useState(null);
  const [diagnostics, setDiagnostics] = useState([]);
  const cioListeners = useRef(new Set());
  const cioHistory = useRef(new Uint8Array(0));
  const scopeListeners = useRef(new Set());

  const emitCio = (bytes, reset) => {
    if (reset) cioHistory.current = new Uint8Array(0);
    const merged = new Uint8Array(cioHistory.current.length + bytes.length);
    merged.set(cioHistory.current);
    merged.set(bytes, cioHistory.current.length);
    cioHistory.current = merged.length > 65536 ? merged.slice(merged.length - 65536) : merged;
    cioListeners.current.forEach((fn) => fn(bytes, reset));
  };

  const emitFrame = (frame) => {
    lastFrame.current = frame;
    frameListeners.current.forEach((fn) => fn(frame));
  };

  const emitPendulum = (pd) => {
    lastPendulum.current = pd;
    pendulumListeners.current.forEach((fn) => fn(pd));
  };

  const onMessage = useCallback((ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    messageListeners.current.forEach((l) => l.types.includes(msg.type) && l.fn(msg));
    switch (msg.type) {
      case 'hello':
        setRenodeState(msg.renode);
        setLeds(msg.leds || {});
        setLedLevels(msg.ledLevels || {});
        if (msg.fb) emitFrame(decodeFrame(msg.fb));
        if (msg.pd) emitPendulum(decodePendulum(msg.pd));
        if (msg.uartConfig) setUartConfig(msg.uartConfig);
        setBcd(msg.bcd || null);
        setDiagnostics(msg.diagnostics || []);
        emitCio(base64ToBytes(msg.cio), true);
        break;
      case 'bcd':
        setBcd({ digits: msg.digits, enable: msg.enable, data: msg.data });
        break;
      case 'cio':
        emitCio(base64ToBytes(msg.data), false);
        break;
      case 'diag':
        setDiagnostics((list) => mergeDiag(list, msg));
        break;
      case 'diagReset':
        setDiagnostics([]);
        break;
      case 'uartconfig':
        // setting of one UART device (uartConfig = { [device id]: { baud, format } })
        setUartConfig((c) => ({ ...(c || {}), [msg.id]: { baud: msg.baud, format: msg.format } }));
        break;
      case 'signals':
      case 'edges':
        // Signalstrom (Flanken der Leitungen, z. B. uart0.tx) für Oszilloskop/Logikanalysator
        signalListeners.current.forEach((fn) => fn(msg));
        break;
      case 'leds':
        setLeds({ ...msg.states });
        setLedLevels({ ...(msg.levels || {}) });
        break;
      case 'fb':
        emitFrame(decodeFrame(msg));
        break;
      case 'pd':
        emitPendulum(decodePendulum(msg));
        break;
      case 'pdev':
        pendulumEventListeners.current.forEach((fn) => fn(msg));
        break;
      case 'scope':
        scopeListeners.current.forEach((fn) => fn(msg));
        break;
      case 'renode':
        setRenodeState(msg.state);
        if (msg.state === 'stopped') {
          setLeds({});
          setLedLevels({});
        }
        break;
      case 'error':
        setLastError(msg.message);
        break;
      default:
    }
  }, []);

  const { status, send: sendRaw } = useReconnectingWebSocket(CONTROL_WS_URL, {
    enabled: live || watchOnly,
    onMessage,
    onClose: () => setRenodeState('unknown'),
  });

  // Vorschau -> Simulation: Hinweise der Vorschau löschen
  useEffect(() => {
    if (!live) return;
    setLastError((e) => (e === NO_FIRMWARE_HINT ? null : e));
    setRenodeState((s) => (s === 'preview' ? 'unknown' : s));
  }, [live]);

  // Pause: das Pendel-Widget hält sofort an (nicht erst mit der nächsten Meldung der Simulation)
  const send = useCallback(
    (msg) => {
      if (!live) {
        // Vorschau: Terminal-Einstellung im Backend merken (gilt beim Start), sonst nur Hinweis
        if (msg && msg.type === 'uartconfig' && experimentId && !watchOnly) {
          const next = { baud: msg.baud, format: msg.format };
          setUartConfig((c) => ({ ...(c || {}), [msg.id]: next }));
          saveTerminal(experimentId, msg.id, next.baud, next.format).catch((e) => setLastError(e.message));
          return true;
        }
        // watchOnly (Idle-Simulation per GDB): Abos und UART-Senden durchlassen, Bedienhandlungen
        // nicht – die steuern sonst die per GDB laufende CPU
        if (watchOnly && msg && WATCH_MESSAGES.has(msg.type)) return sendRaw(msg);
        // Reine Vorschau (kein Socket verbunden): Diagnose-Liste lokal leeren
        if (msg && msg.type === 'clearDiagnostics') {
          setDiagnostics([]);
          return true;
        }
        if (msg && USER_ACTIONS.has(msg.type)) setLastError(watchOnly ? IDLE_GDB_HINT : NO_FIRMWARE_HINT);
        return false;
      }
      if (msg && msg.type === 'pause') pendulumEventListeners.current.forEach((fn) => fn({ type: 'pausing' }));
      return sendRaw(msg);
    },
    [sendRaw, live, watchOnly, experimentId],
  );

  const subscribeFrame = useCallback((fn) => {
    frameListeners.current.add(fn);
    if (lastFrame.current) fn(lastFrame.current);
    return () => frameListeners.current.delete(fn);
  }, []);

  /** Pendel-Ereignisse (LED-Wechsel mit virtueller Zeit und Phase), ohne Puffer */
  const subscribePendulumEvents = useCallback((fn) => {
    pendulumEventListeners.current.add(fn);
    return () => pendulumEventListeners.current.delete(fn);
  }, []);

  const subscribePendulum = useCallback((fn) => {
    pendulumListeners.current.add(fn);
    if (lastPendulum.current) fn(lastPendulum.current);
    return () => pendulumListeners.current.delete(fn);
  }, []);

  /** Nachrichten "signals" und "edges" (Abo vorher mit send({type:'subscribe', signals:[...]})) */
  const subscribeSignalStream = useCallback((fn) => {
    signalListeners.current.add(fn);
    return () => signalListeners.current.delete(fn);
  }, []);

  /** Beliebige Nachrichtentypen, z. B. subscribeMessage(['sim'], fn) */
  const subscribeMessage = useCallback((types, fn) => {
    const l = { types, fn };
    messageListeners.current.add(l);
    return () => messageListeners.current.delete(l);
  }, []);

  /** Oszilloskop-Daten (Pegelwechsel der angeforderten Pins), ohne Puffer */
  const subscribeScope = useCallback((fn) => {
    scopeListeners.current.add(fn);
    return () => scopeListeners.current.delete(fn);
  }, []);

  /** printf-Ausgabe (CCS-Konsole): fn(bytes, reset); beim Anmelden kommt die bisherige Ausgabe */
  const subscribeCio = useCallback((fn) => {
    cioListeners.current.add(fn);
    fn(cioHistory.current, true);
    return () => cioListeners.current.delete(fn);
  }, []);

  const value = useMemo(
    () => ({
      live,
      watchOnly,
      status,
      renodeState,
      leds,
      ledLevels,
      bcd,
      diagnostics,
      send,
      subscribeFrame,
      subscribePendulum,
      subscribePendulumEvents,
      subscribeSignalStream,
      subscribeMessage,
      uartConfig,
      subscribeCio,
      subscribeScope,
      lastError,
      clearError: () => setLastError(null),
    }),
    [live, watchOnly, status, renodeState, leds, ledLevels, bcd, diagnostics, send, subscribeFrame, subscribePendulum, subscribePendulumEvents,
      subscribeSignalStream, subscribeMessage, uartConfig, subscribeCio, subscribeScope, lastError],
  );

  return <ControlSocketContext.Provider value={value}>{children}</ControlSocketContext.Provider>;
}

export function useControlSocket() {
  const ctx = useContext(ControlSocketContext);
  if (!ctx) throw new Error('useControlSocket used outside of <ControlSocketProvider>');
  return ctx;
}
