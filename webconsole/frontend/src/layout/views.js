import { useCallback, useEffect, useRef, useState } from 'react';

/*
 * Views of the web console: Simulator and IDE.
 *   tabs:  one of the two fills the window (switch in the header)
 *   split: side by side, IDE left, simulator right, divider can be dragged – only possible when the
 *          window is at least SPLIT_MIN_PX wide; in a narrower window the tabs apply again (the
 *          choice is kept and comes back when the window is wide enough)
 * Stored in the browser (localStorage) like the panel layout.
 *
 * Own windows: "?view=ide" / "?view=sim" in the address = a window with only this view (e.g. IDE on one
 * screen, simulator on another). Such a window does not load the other view at all and does not change
 * the stored choice of the normal window. openWindow() opens the other view in its own window.
 */
export const WINDOW_NAMES = { ide: 'renode4mc-ide', sim: 'renode4mc-sim' };

/** 'ide' | 'sim' for a window opened with ?view=…, otherwise null */
export function singleView() {
  try {
    const v = new URLSearchParams(window.location.search).get('view');
    return v === 'ide' || v === 'sim' ? v : null;
  } catch {
    return null;
  }
}

/**
 * Shows the view in its own window: brings an open window forward (without reloading it), otherwise
 * opens a new one. The calling normal window takes the name of the view it keeps showing, so the other
 * window can find it again with the same function.
 */
export function openWindow(view, keep) {
  if (keep && !singleView()) window.name = WINDOW_NAMES[keep];
  const url = `${window.location.pathname}?view=${view}`;
  const w = window.open('', WINDOW_NAMES[view]);
  if (!w) return null; // pop-up blocked
  try {
    if (w.location.href === 'about:blank') w.location.replace(url);
  } catch {
    w.location = url;
  }
  w.focus();
  return w;
}
export const SPLIT_MIN_PX = 1200;
const MIN_PANE_PX = 420;
const STORE_KEY = 'renode4mc.views.v1';

function load() {
  try {
    const v = JSON.parse(window.localStorage.getItem(STORE_KEY) ?? 'null');
    if (v && typeof v === 'object') {
      return {
        tab: v.tab === 'ide' ? 'ide' : 'sim',
        split: !!v.split,
        ratio: Number.isFinite(v.ratio) ? Math.min(0.8, Math.max(0.2, v.ratio)) : 0.55,
      };
    }
  } catch {
    /* no storage */
  }
  return { tab: 'sim', split: false, ratio: 0.55 };
}

function useWide() {
  const get = () => typeof window !== 'undefined' && window.innerWidth >= SPLIT_MIN_PX;
  const [wide, setWide] = useState(get);
  useEffect(() => {
    const on = () => setWide(get());
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return wide;
}

export function useViews() {
  const [single] = useState(singleView);
  const [state, setState] = useState(load);
  const wide = useWide();
  const containerRef = useRef(null);

  useEffect(() => {
    if (single) return; // a window with one view does not change the choice of the normal window
    try {
      window.localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch {
      /* no storage */
    }
  }, [state, single]);

  useEffect(() => {
    if (!single) return;
    window.name = WINDOW_NAMES[single]; // openWindow() finds it again instead of opening a second one
    document.title = `${single === 'ide' ? 'IDE' : 'Simulator'} – ${document.title.replace(/^(IDE|Simulator) – /, '')}`;
  }, [single]);

  const split = !single && state.split && wide;
  const mode = single || (split ? 'split' : state.tab);

  // The IDE is only loaded when it is shown for the first time, then it stays (editor state)
  const [ideMounted, setIdeMounted] = useState(mode !== 'sim');
  useEffect(() => {
    if (mode !== 'sim') setIdeMounted(true);
  }, [mode]);

  const setTab = useCallback((tab) => setState((s) => ({ ...s, tab, split: false })), []);
  const setSplit = useCallback((v) => setState((s) => ({ ...s, split: v })), []);
  const setRatio = useCallback((ratio) => setState((s) => ({ ...s, ratio })), []);

  const startResize = useCallback((e) => {
    const el = containerRef.current;
    if (!el || (e.button !== undefined && e.button !== 0)) return;
    e.preventDefault();
    const rect = el.getBoundingClientRect();
    const min = Math.min(0.45, MIN_PANE_PX / rect.width);
    document.body.classList.add('view-resizing');
    const move = (ev) => {
      const r = (ev.clientX - rect.left) / rect.width;
      setState((s) => ({ ...s, ratio: Math.min(1 - min, Math.max(min, r)) }));
    };
    const up = () => {
      document.body.classList.remove('view-resizing');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      window.dispatchEvent(new Event('resize')); // terminals/scope adapt to the new width
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }, []);

  return {
    single,
    mode,
    tab: state.tab,
    split,
    splitChosen: state.split,
    wide,
    ratio: state.ratio,
    ideMounted,
    containerRef,
    setTab,
    setSplit,
    setRatio,
    startResize,
  };
}

/** Width available to the simulator (for the default panel layout) */
export function simPaneWidth() {
  const el = typeof document !== 'undefined' && document.querySelector('.sim-pane');
  return (el && el.clientWidth) || window.innerWidth;
}
