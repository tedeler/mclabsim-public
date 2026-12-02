import { useCallback, useEffect, useRef } from 'react';

/*
 * One experiment selection for all windows of the web console in this browser (e.g. IDE in one window,
 * simulator in another). Otherwise every window would report its own selection to the backend and the
 * target of Build & load / F5 would change with whichever window polled last.
 *
 * BroadcastChannel: a selection in one window is taken over by the others; a new window asks the open
 * ones for the current selection ("hello").
 */
const CHANNEL = 'renode4mc-selection';

/**
 * Returns announce(id): call it for a selection the USER made (choice in the list, start); defaults of a
 * window (first experiment of the list) are not announced, so a new window does not change the others.
 */
export function useSharedSelection(selectedId, setSelectedId) {
  const chan = useRef(null);
  const current = useRef(selectedId);
  current.current = selectedId;

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return undefined;
    const ch = new BroadcastChannel(CHANNEL);
    chan.current = ch;
    ch.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'hello' && current.current) ch.postMessage({ type: 'select', id: current.current });
      if (m.type === 'select' && m.id && m.id !== current.current) setSelectedId(m.id);
    };
    ch.postMessage({ type: 'hello' });
    return () => {
      ch.close();
      chan.current = null;
    };
  }, [setSelectedId]);

  return useCallback((id) => {
    if (id && chan.current) chan.current.postMessage({ type: 'select', id });
  }, []);
}
