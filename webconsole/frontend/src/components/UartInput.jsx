import { useRef, useState } from 'react';

import { parseHexBytes } from '../uartHex.js';

// Special-char buttons, rendered in three rows: insert into the input field – as ASCII char in
// text mode, as hex in hex mode. "<X>-as-data" is the escaped form: 0x7d (ESC) followed by the
// byte with bit 5 inverted (0x7e ^ 0x20 = 0x5e, 0x7f ^ 0x20 = 0x5f, 0x7d ^ 0x20 = 0x5d, ...)
const SPECIAL_GROUPS = [
  // line 0: TMK, EET, ESC and the 3 corresponding as-data buttons
  [
    { label: 'TMK', bytes: [0x7e] },
    { label: 'EET', bytes: [0x7f] },
    { label: 'ESC', bytes: [0x7d] },
    { label: 'TMK-as-data', bytes: [0x7d, 0x7e ^ 0x20] },
    { label: 'EET-as-data', bytes: [0x7d, 0x7f ^ 0x20] },
    { label: 'ESC-as-data', bytes: [0x7d, 0x7d ^ 0x20] },
  ],
  // line 1: TS0..TS7 = 0x08..0x0f
  Array.from({ length: 8 }, (_, i) => ({ label: `TS${i}`, bytes: [0x08 + i] })),
  // line 2: their escaped forms (0x7d, byte ^ 0x20)
  Array.from({ length: 8 }, (_, i) => ({ label: `TS${i}-as-data`, bytes: [0x7d, (0x08 + i) ^ 0x20] })),
];

/**
 * Input line of a UART device (experiment element type "uart" with "input": true): text field with
 * Send button, CR and hex input, history, preset buttons and special-character buttons.
 * It is part of the device's widget (UartDevice.jsx) and sends over the SAME channel as the
 * terminal window – the UART WebSocket of that device (docs/UART_DATAFLOW.md). sendBytes(Uint8Array)
 * returns false when the channel is not open. The device encodes the bytes with its own setting.
 */
export default function UartInput({ id, buttons = [], cr = true, canSend, sendBytes }) {
  const [text, setText] = useState('');
  const [withCr, setWithCr] = useState(cr);
  const [hex, setHex] = useState(false);
  const [err, setErr] = useState('');
  const inputRef = useRef(null);
  // History of sent inputs (per widget, in localStorage): re-enter a previous value via the dropdown
  const [history, setHistory] = useState(() => {
    try {
      const h = JSON.parse(localStorage.getItem(`uarttx-history-${id}`));
      return Array.isArray(h) ? h.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  });

  const submit = (t) => {
    if (!t) return;
    let ok;
    if (hex) {
      const r = parseHexBytes(t);
      if (r.error) {
        setErr(r.error);
        return;
      }
      setErr('');
      ok = sendBytes(Uint8Array.from(withCr ? [...r.bytes, 0x0d] : r.bytes));
    } else {
      // text: one byte per character (Latin-1, like a terminal program without UTF-8)
      ok = sendBytes(Uint8Array.from([...(withCr ? `${t}\r` : t)].map((c) => c.charCodeAt(0) & 0xff)));
    }
    if (ok) {
      setHistory((h) => {
        const next = [t, ...h.filter((x) => x !== t)].slice(0, 20);
        try {
          localStorage.setItem(`uarttx-history-${id}`, JSON.stringify(next));
        } catch {
          /* storage unavailable – history stays in memory */
        }
        return next;
      });
    }
    setText('');
  };

  // Toggle hex mode and translate the input: ASCII -> hex when ticked, hex -> ASCII when unticked
  const toggleHex = () => {
    if (!hex) {
      const bytes = [...text].map((c) => c.charCodeAt(0) & 0xff);
      setText(bytes.map((b) => b.toString(16).padStart(2, '0')).join(' '));
    } else {
      const r = parseHexBytes(text);
      if (r.error) {
        setErr(r.error);
        return; // not valid hex – stay in hex mode
      }
      setErr('');
      setText(r.bytes.map((b) => String.fromCharCode(b)).join(''));
    }
    setHex(!hex);
  };

  // Insert bytes at the cursor position of the input: hex string in hex mode, raw characters in
  // text mode. In hex mode, separating spaces are added around the inserted hex when needed.
  const insertBytes = (bytes) => {
    const s = hex
      ? bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')
      : bytes.map((b) => String.fromCharCode(b)).join('');
    const el = inputRef.current;
    const start = el ? (el.selectionStart ?? text.length) : text.length;
    const end = el ? (el.selectionEnd ?? start) : start;
    let ins = s;
    if (hex) {
      if (start > 0 && !/\s/.test(text[start - 1])) ins = ` ${ins}`;
      if (end < text.length && !/\s/.test(text[end])) ins = `${ins} `;
    }
    setText(text.slice(0, start) + ins + text.slice(end));
    const pos = start + ins.length;
    requestAnimationFrame(() => {
      const el2 = inputRef.current;
      if (el2) {
        el2.focus();
        el2.setSelectionRange(pos, pos);
      }
    });
    setErr('');
  };

  return (
    <div className="uart-input">
      <div className="uart-send">
        <input
          ref={inputRef}
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit(text);
          }}
          placeholder={hex ? 'Hex bytes, e.g. 41 42 0x0D …' : 'Send …'}
          disabled={!canSend}
        />
        <label>
          <input type="checkbox" checked={withCr} onChange={(e) => setWithCr(e.target.checked)} disabled={!canSend} />
          CR
        </label>
        <label title="Hex mode: parse the input as hex bytes; toggling translates the input between ASCII and hex">
          <input type="checkbox" checked={hex} onChange={toggleHex} disabled={!canSend} />
          Hex
        </label>
        <button className="btn small" onClick={() => submit(text)} disabled={!canSend || !text}>
          Send
        </button>
        {err && <span className="uart-err">{err}</span>}
        {history.length > 0 && (
          <select
            className="uarttx-history"
            value=""
            title="Previously sent – pick one to re-enter it"
            onChange={(e) => {
              if (e.target.value) setText(e.target.value);
            }}
          >
            <option value="">History …</option>
            {history.map((h) => (
              <option key={h} value={h}>
                {h.length > 28 ? `${h.slice(0, 28)}…` : h}
              </option>
            ))}
          </select>
        )}
      </div>
      {buttons.length > 0 && (
      <div className="uarttx-buttons">
          {buttons.map((b) => (
            <button key={b} className="btn small" disabled={!canSend} onClick={() => submit(b)} title={`Send "${b}${withCr ? '\\r' : ''}"`}>
              {b}
            </button>
          ))}
      </div>
      )}
      {SPECIAL_GROUPS.map((group, gi) => (
        <div className="uarttx-buttons" key={gi}>
        {group.map((s) => (
          <button
            key={s.label}
            type="button"
            className="btn small"
            disabled={!canSend}
            onClick={() => insertBytes(s.bytes)}
            title={`Insert ${s.bytes.map((b) => `0x${b.toString(16).padStart(2, '0')}`).join(' ')} (${hex ? 'hex' : 'ASCII'} into the input)`}
          >
            {s.label}
          </button>
        ))}
        </div>
      ))}
    </div>
  );
}

