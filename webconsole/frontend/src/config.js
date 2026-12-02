// Run-time settings injected by the backend into index.html (server.js, sendIndex):
//   base          path prefix, e.g. "/s/abc123" behind the platform's proxy, "" at the root
//   wsSameOrigin  WebSockets through the page's own port under <base>/ws/… (one port for everything)
// Without them (vite dev server) the WebSockets use their own ports 3333/3334 as before.
const injected = (typeof window !== 'undefined' && window.__R4MC__) || null;
const host = window.location.hostname || 'localhost';
const wsProto = window.location.protocol === 'https:' ? 'wss' : 'ws';
const sameOrigin = `${wsProto}://${window.location.host}${injected ? injected.base : ''}`;

export const BASE_PATH = injected ? injected.base : '';
export const API_BASE = import.meta.env.VITE_API_BASE ?? BASE_PATH;
export const UART_WS_URL =
  import.meta.env.VITE_UART_WS_URL ?? (injected?.wsSameOrigin ? `${sameOrigin}/ws/uart` : `${wsProto}://${host}:3333`);
/** Channel of one UART device (experiment element type "uart"): both directions, bytes unchanged */
export const uartWsUrl = (id) => `${UART_WS_URL}/?id=${encodeURIComponent(id)}`;
export const CONTROL_WS_URL =
  import.meta.env.VITE_CONTROL_WS_URL ?? (injected?.wsSameOrigin ? `${sameOrigin}/ws/control` : `${wsProto}://${host}:3334`);
