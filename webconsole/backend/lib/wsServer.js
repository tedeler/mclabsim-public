'use strict';

const http = require('http');
const { WebSocketServer } = require('ws');

/**
 * WebSocket server that is reachable two ways:
 *   - on its own TCP port (port > 0; standalone/Docker: ws://<host>:3333, :3334 as before)
 *   - through the main HTTP server under a path (handleUpgrade, e.g. <base>/ws/uart), so that the web
 *     console works behind a reverse proxy with only ONE port (platform: one container per session)
 * port 0 = only the path.
 */
function createWss(port, name) {
  const wss = new WebSocketServer({ noServer: true });
  let server = null;
  if (port > 0) {
    server = http.createServer((_req, res) => res.writeHead(426).end('WebSocket only'));
    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
    server.listen(port, () => console.log(`[${name}] WebSocket on port ${port}`));
  }
  const close = wss.close.bind(wss);
  wss.close = (cb) => {
    if (server) server.close();
    close(cb);
  };
  /** For the upgrade handler of the main HTTP server */
  wss.handlePathUpgrade = (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  return wss;
}

module.exports = { createWss };
