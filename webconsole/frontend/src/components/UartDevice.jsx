import { useEffect, useRef } from 'react';
import { useControlSocket } from '../context/ControlSocket.jsx';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { uartWsUrl } from '../config.js';
import { useReconnectingWebSocket } from '../hooks/useReconnectingWebSocket.js';
import Widget from './Widget.jsx';
import UartInput from './UartInput.jsx';

const BAUD_RATES = [300, 1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const PARITIES = [
  ['N', 'none'],
  ['E', 'even'],
  ['O', 'odd'],
  ['M', 'Mark (1)'],
  ['S', 'Space (0)'],
];

/**
 * Setting of a UART device (like in Tera Term: baud rate, data bits, parity, stop bits).
 * The device sends and decodes the line with THIS setting – if it does not match the firmware,
 * wrong characters appear, just as on the real hardware.
 */
function DeviceSettings({ id }) {
  const { send, uartConfig, status, live } = useControlSocket();
  const cfg = uartConfig && uartConfig[id];
  if (!cfg) return null;
  const { baud, format } = cfg;
  const set = (patch) => {
    const next = { baud, format, ...patch };
    send({ type: 'uartconfig', id, baud: Number(next.baud), format: next.format });
  };
  const setFmt = (i, ch) => set({ format: format.slice(0, i) + ch + format.slice(i + 1) });
  // Preview (no firmware): adjustable, applies at start
  const disabled = live && status !== 'open';
  return (
    <div className="uart-settings" title="Setting of this UART device (like a terminal program on the PC)">
      <label>
        Baud
        <select value={baud} disabled={disabled} onChange={(e) => set({ baud: e.target.value })}>
          {!BAUD_RATES.includes(baud) && <option value={baud}>{baud}</option>}
          {BAUD_RATES.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
      </label>
      <label>
        Data
        <select value={format[0]} disabled={disabled} onChange={(e) => setFmt(0, e.target.value)}>
          {['5', '6', '7', '8'].map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
      </label>
      <label>
        Parity
        <select value={format[1]} disabled={disabled} onChange={(e) => setFmt(1, e.target.value)}>
          {PARITIES.map(([v, t]) => (
            <option key={v} value={v}>
              {t}
            </option>
          ))}
        </select>
      </label>
      <label>
        Stop
        <select value={format[2]} disabled={disabled} onChange={(e) => setFmt(2, e.target.value)}>
          {['1', '2'].map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
      </label>
      <span className="uart-format">{`${baud} ${format}`}</span>
    </div>
  );
}

// Show a received CR without a following LF as a line break (Tera Term: "New-line Receive CR+LF")
function crToCrlf(bytes, state) {
  const out = [];
  for (const b of bytes) {
    if (state.cr && b !== 0x0a) out.push(0x0a);
    out.push(b);
    state.cr = b === 0x0d;
  }
  return new Uint8Array(out);
}

/**
 * Widget of one UART device (experiment element type "uart", docs/UART_DATAFLOW.md). ONE channel to
 * the device – the UART WebSocket ws://<host>:3333/?id=<device id> – carries everything:
 *   terminal window ("terminal": true): xterm.js shows what the device decodes from the firmware's
 *     TX line; typed characters go to the device
 *   input line ("input": true): text/hex/preset buttons (UartInput.jsx), sent over the same channel
 *   settings: baud rate and format of the device (control message "uartconfig")
 * localEcho: show typed/sent characters locally (Tera Term "Local echo"), crlf: show a received CR
 * as a new line. Both as in the terminal settings of the lab handout (Lab 4).
 */
export default function UartDevice({ device }) {
  const { id, label, terminal = true, input = false, buttons = [], cr = true, localEcho = false, crlf = false } = device;
  const { live, watchOnly } = useControlSocket();
  const optsRef = useRef({ localEcho, crlf });
  optsRef.current = { localEcho, crlf, live, watchOnly };
  const crState = useRef({ cr: false });
  const containerRef = useRef(null);
  const termRef = useRef(null);
  const sendRef = useRef(() => false);

  const { status, send } = useReconnectingWebSocket(uartWsUrl(id), {
    // watchOnly: idle simulation via GDB – the idle machine serves every UART on TCP, so the
    // device shows the output of the firmware loaded via GDB
    enabled: live || watchOnly,
    binaryType: 'arraybuffer',
    onOpen: () => termRef.current?.writeln('\x1b[32m[UART connected]\x1b[0m'),
    onMessage: (ev) => {
      const t = termRef.current;
      if (!t) return;
      let data = typeof ev.data === 'string' ? new TextEncoder().encode(ev.data) : new Uint8Array(ev.data);
      if (optsRef.current.crlf) data = crToCrlf(data, crState.current);
      t.write(data);
    },
    onClose: (ev) => {
      const t = termRef.current;
      if (!t) return;
      if (ev.code === 4000) {
        t.reset();
        t.writeln('\x1b[33m[Renode restarted – reconnecting …]\x1b[0m');
      } else {
        t.writeln('\x1b[31m[UART disconnected – reconnecting …]\x1b[0m');
      }
    },
  });
  sendRef.current = send;

  // bytes to the device; in the terminal window shown locally with local echo
  const sendBytes = (bytes) => {
    const ok = sendRef.current(bytes);
    const term = termRef.current;
    if (ok && term && optsRef.current.localEcho) {
      term.write(optsRef.current.crlf ? crToCrlf(bytes, { cr: false }) : bytes);
      if (optsRef.current.crlf && bytes[bytes.length - 1] === 0x0d) term.write('\n');
    }
    return ok;
  };
  const sendBytesRef = useRef(sendBytes);
  sendBytesRef.current = sendBytes;

  // Hinweis nur, wenn weder ein Versuch läuft noch die Idle-Simulation per GDB verbunden ist
  useEffect(() => {
    const t = termRef.current;
    if (t && !live && !watchOnly) t.writeln('\x1b[90m[No firmware loaded – the terminal connects after Start]\x1b[0m');
  }, [live, watchOnly]);

  useEffect(() => {
    if (!terminal) return undefined;
    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      scrollback: 5000,
      theme: { background: '#0b1020', foreground: '#d6e2ff', cursor: '#7dd3fc' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    fit.fit();
    termRef.current = term;

    const encoder = new TextEncoder();
    const sub = term.onData((d) => sendBytesRef.current(encoder.encode(d)));

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        /* Container invisible */
      }
    });
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      sub.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [terminal]);

  return (
    <Widget
      title={terminal ? `UART monitor ${id}` : `UART input ${id}`}
      subtitle={label}
      status={live || watchOnly ? status : undefined}
      className={terminal ? 'uart' : 'uart uart-input-only'}
      actions={
        terminal && (
          <button className="btn small" onClick={() => termRef.current?.clear()}>
            Clear
          </button>
        )
      }
    >
      {terminal && <div className="terminal" ref={containerRef} />}
      {input && (
        <UartInput id={id} buttons={buttons} cr={cr} canSend={(live || watchOnly) && status === 'open'} sendBytes={(b) => sendBytesRef.current(b)} />
      )}
      <div className="row-actions">
        <DeviceSettings id={id} />
      </div>
    </Widget>
  );
}
