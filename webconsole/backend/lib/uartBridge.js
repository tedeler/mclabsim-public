'use strict';

const net = require('net');
const { WebSocketServer, WebSocket } = require('ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HISTORY_BYTES = 16 * 1024;

/**
 * Bridge: UART devices in Renode (UartHostTerminal.ServeTcp, one TCP port per device) <->
 * WebSocket (binary frames). The ONE transport between browser and UART device
 * (docs/UART_DATAFLOW.md): every widget of a device – terminal window, input line – uses the
 * channel of that device, in both directions.
 *
 *   ws://<host>:3333/?id=<device id>   channel of the device with this id (experiment "uart" element)
 *   ws://<host>:3333                   first device of the experiment (older clients, tests)
 *
 * Several browser clients share the one TCP connection of a channel. Browser -> device: bytes
 * unchanged; the device encodes them with ITS setting. Device -> browser: the bytes it has
 * decoded from the firmware's TX line.
 */
class UartBridge {
  constructor({ wsPort, renodeHost, renodePort }) {
    this.renodeHost = renodeHost;
    this.renodePort = renodePort; // base port: device on UART n listens on renodePort + n
    this.channels = new Map(); // id -> { id, port, sock, history, historyBytes }

    this.wss = new WebSocketServer({ port: wsPort });
    this.wss.on('connection', (ws, req) => {
      let id = null;
      try {
        id = new URL(req.url || '/', 'http://x').searchParams.get('id');
      } catch {
        id = null;
      }
      ws.channelId = id;
      const ch = this._channelOf(ws);
      if (ch) for (const chunk of ch.history) ws.send(chunk, { binary: true });
      ws.on('message', (data) => {
        const c = this._channelOf(ws);
        if (c && c.sock && !c.sock.destroyed) c.sock.write(Buffer.from(data));
      });
    });
    console.log(`[uart] WebSocket on port ${wsPort}`);
  }

  /** Channel of a client: the requested device, without id the first one */
  _channelOf(ws) {
    if (ws.channelId) return this.channels.get(ws.channelId) || null;
    return this.channels.values().next().value || null;
  }

  _broadcast(ch, chunk) {
    ch.history.push(chunk);
    ch.historyBytes += chunk.length;
    while (ch.historyBytes > HISTORY_BYTES && ch.history.length > 1) ch.historyBytes -= ch.history.shift().length;
    for (const ws of this.wss.clients) {
      if (ws.readyState === WebSocket.OPEN && this._channelOf(ws) === ch) ws.send(chunk, { binary: true });
    }
  }

  /**
   * True if the bridge is connected to exactly these devices (same ids and ports, every TCP
   * connection open) – then re-attaching (idle machine, preview change) can be skipped.
   */
  isAttachedTo(devices) {
    if (devices.length !== this.channels.size) return false;
    return devices.every((d) => {
      const ch = this.channels.get(d.id);
      return ch && ch.port === d.port && ch.sock && !ch.sock.destroyed;
    });
  }

  /**
   * Connects the channels to the devices in Renode (with retries).
   * devices: [{ id, port }] – port = TCP port of UartHostTerminal.ServeTcp of that device.
   */
  async attach(devices, timeoutMs, isAlive = () => true) {
    this.channels = new Map(devices.map((d) => [d.id, { id: d.id, port: d.port, sock: null, history: [], historyBytes: 0 }]));
    await Promise.all([...this.channels.values()].map((ch) => this._connect(ch, timeoutMs, isAlive)));
  }

  async _connect(ch, timeoutMs, isAlive) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isAlive()) throw new Error('Renode process has terminated');
      if (this.channels.get(ch.id) !== ch) return; // detached meanwhile
      try {
        const sock = await new Promise((resolve, reject) => {
          const s = net.connect({ host: this.renodeHost, port: ch.port });
          s.once('error', reject);
          s.once('connect', () => {
            s.removeListener('error', reject);
            resolve(s);
          });
        });
        sock.setNoDelay(true);
        sock.on('data', (d) => this._broadcast(ch, d));
        sock.on('error', () => {});
        sock.on('close', () => {
          if (ch.sock === sock) ch.sock = null;
        });
        ch.sock = sock;
        console.log(`[uart] device "${ch.id}" connected (TCP ${ch.port})`);
        return;
      } catch {
        await sleep(300);
      }
    }
    throw new Error(`Renode UART device "${ch.id}" (TCP ${ch.port}) not reachable`);
  }

  /** Disconnects Renode and forces all browsers to reconnect (code 4000 = restart). */
  detach(reason = 'renode-restart') {
    for (const ch of this.channels.values()) if (ch.sock) ch.sock.destroy();
    this.channels = new Map();
    for (const ws of this.wss.clients) ws.close(4000, reason);
  }

  close() {
    this.detach('shutdown');
    this.wss.close();
  }
}

module.exports = { UartBridge };
