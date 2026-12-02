'use strict';

const net = require('net');

/**
 * Client für den Abfrage-Port von TivaSysCtl (ServeQueries, Standard 1235): eine Zeile Anfrage
 * (Base64 der Befehlsliste), eine Zeile Antwort ("Z:<Base64 von gzip>"). Ersetzt für die
 * regelmäßigen Abfragen den Telnet-Monitor, der Antworten Zeichen für Zeichen sendet.
 * Anfragen strikt nacheinander (das Backend reiht sie in die Monitor-Warteschlange ein).
 */
class QueryClient {
  constructor({ host, port }) {
    this.host = host;
    this.port = port;
    this.sock = null;
    this.buffer = '';
    this.pending = null;
  }

  get connected() {
    return !!this.sock;
  }

  /** Verbindet (mit Retries); wirft, wenn der Port nicht erreichbar ist */
  async connect(timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    let lastErr;
    while (Date.now() < deadline) {
      try {
        this.sock = await new Promise((resolve, reject) => {
          const s = net.connect({ host: this.host, port: this.port });
          s.once('error', reject);
          s.once('connect', () => {
            s.removeListener('error', reject);
            resolve(s);
          });
        });
        this.sock.setNoDelay(true);
        this.sock.on('data', (d) => this._onData(d));
        this.sock.on('error', () => {});
        this.sock.on('close', () => {
          this.sock = null;
          if (this.pending) this.pending.reject(new Error('Query port closed'));
          this.pending = null;
        });
        return;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    throw new Error(`Query port ${this.port} not reachable: ${lastErr ? lastErr.message : 'timeout'}`);
  }

  _onData(d) {
    this.buffer += d.toString('latin1');
    const nl = this.buffer.indexOf('\n');
    if (nl < 0 || !this.pending) return;
    const line = this.buffer.slice(0, nl);
    this.buffer = this.buffer.slice(nl + 1);
    const p = this.pending;
    this.pending = null;
    p.resolve(line);
  }

  /**
   * Eine Anfrage (Base64 der Befehlsliste) -> Antwortzeile. Mit Timeout: antwortet der Port
   * nicht (z. B. weil die Emulation gerade per GDB angehalten ist), wird der Socket geschlossen
   * und die Anfrage abgelehnt – sonst bliebe pending ewig stehen und jede weitere Anfrage
   * würde mit "A query is already running" abgelehnt.
   */
  request(b64, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (!this.sock) return reject(new Error('Query port not connected'));
      if (this.pending) return reject(new Error('A query is already running'));
      const settle = (fn, v) => {
        clearTimeout(timer);
        this.pending = null;
        fn(v);
      };
      const timer = setTimeout(() => {
        this.close(); // Socket hängt – verwerfen; Aufrufer fallen auf den Telnet-Monitor zurück
        settle(reject, new Error('Query port timeout'));
      }, timeoutMs);
      this.pending = { resolve: (v) => settle(resolve, v), reject: (e) => settle(reject, e) };
      try {
        this.sock.write(`${b64}\n`);
      } catch (e) {
        settle(reject, e);
      }
    });
  }

  close() {
    if (this.sock) this.sock.destroy();
    this.sock = null;
  }
}

module.exports = { QueryClient };
