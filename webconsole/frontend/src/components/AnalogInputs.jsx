import { useEffect, useRef, useState } from 'react';
import { useControlSocket } from '../context/ControlSocket.jsx';
import Widget from './Widget.jsx';

const VREF = 3.3; // VDDA of the board = reference of the ADC (ADCCTL.VREF = 0)

/** Ideal 12-bit result for a voltage (data sheet 15.3.4) – only a hint for the students */
function idealCode(v) {
  return Math.max(0, Math.min(4095, Math.floor((v * 4096) / VREF + 1e-9)));
}

/**
 * One potentiometer: slider in volts.
 * onChange -> {type:"analog", id, value} -> backend -> monitor "sysbus.adc0 SetVoltage <AIN> <V>"
 * (throttled to max. 20 updates/s, the last value is always sent).
 */
function AnalogSlider({ input }) {
  const { send, status } = useControlSocket();
  const { id, label, min = 0, max = VREF, step = 0.01, initial = min, pin, ain } = input;
  const [value, setValue] = useState(initial);
  const pending = useRef(null);
  const timer = useRef(null);

  const flush = () => {
    timer.current = null;
    if (pending.current !== null) {
      send({ type: 'analog', id, value: pending.current });
      pending.current = null;
    }
  };

  const onChange = (e) => {
    const v = Number(e.target.value);
    setValue(v);
    pending.current = v;
    if (!timer.current) timer.current = setTimeout(flush, 50);
  };

  // after (re)connecting, set the current value again
  useEffect(() => {
    if (status === 'open') send({ type: 'analog', id, value });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  useEffect(() => () => clearTimeout(timer.current), []);

  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div className="analog-input">
      <div className="analog-head">
        <span className="analog-label" title={`${pin} = AIN${ain}`}>{label ?? id}</span>
        <span className="analog-value">
          {value.toFixed(3)} <span className="sensor-unit">V</span>
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={onChange}
        className="sensor-range"
        aria-label={`Voltage ${label ?? id}`}
      />
      <div className="analog-bar" aria-hidden="true">
        <div className="analog-fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="analog-hint">
        {pin} · AIN{ain} · ideal ADC result ≈ {idealCode(value)} (0x{idealCode(value).toString(16).toUpperCase().padStart(3, '0')})
      </div>
    </div>
  );
}

/** Panel with all analog inputs (experiment elements of type "analog") */
export default function AnalogInputs({ inputs }) {
  return (
    <Widget title="Analog inputs" subtitle="potentiometers at the ADC pins (0 … 3.3 V)" className="sensor analog">
      {inputs.map((a) => (
        <AnalogSlider key={a.id} input={a} />
      ))}
    </Widget>
  );
}
