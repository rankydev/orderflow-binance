// Eine dauerhafte SSE-Upstream-Verbindung mit Neuverbinden (Backoff 1 … 30 s), Stille-Wächter (idleMs ohne
// ein Byte → abbrechen) und Längengrenze je Nachricht. onData bekommt den Inhalt der data:-Zeilen eines
// Blocks; false heißt „Folge gesprungen" → sofort neu verbinden. Wie die Schleife im LiveHub (Etappe 1),
// hier für den Book-Verteiler (Etappe B) als eigene Funktion.

/** Größte erwartete Nachricht (dsnap mit einigen tausend Zeilen ≈ 30 kB) mit Reserve. */
const MAX_EVENT = 1024 * 1024;

export interface SseUpstreamOptions {
  url: string;
  signal: AbortSignal;
  idleMs: number;
  fetchFn?: typeof fetch;
  onConnected(): void;
  /** Verbindung verloren bzw. nicht aufgebaut (wasConnected: vorher verbunden; idle: Stille-Wächter). */
  onDown(error: string, wasConnected: boolean, idle: boolean): void;
  onData(data: string): boolean;
}

export async function runSseUpstream(o: SseUpstreamOptions): Promise<void> {
  const fetchFn = o.fetchFn ?? ((u, i) => fetch(u, i));
  let delay = 1_000;
  let connected = false;
  while (!o.signal.aborted) {
    const conn = new AbortController();
    const abort = () => conn.abort();
    o.signal.addEventListener('abort', abort, { once: true });
    let idle = false;
    try {
      const res = await fetchFn(o.url, {
        signal: conn.signal,
        headers: { accept: 'text/event-stream' },
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      connected = true;
      o.onConnected();
      const since = Date.now();
      const dec = new TextDecoder();
      let buf = '';
      let lastByte = Date.now();
      const watch = setInterval(
        () => {
          if (Date.now() - lastByte > o.idleMs) {
            idle = true;
            conn.abort();
          }
        },
        Math.max(50, Math.floor(o.idleMs / 5)),
      );
      watch.unref();
      try {
        for await (const chunk of res.body) {
          lastByte = Date.now();
          buf += dec.decode(chunk, { stream: true }).replace(/\r\n?/g, '\n');
          for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let data = '';
            for (const line of block.split('\n'))
              if (line.startsWith('data:')) data += line.slice(5);
            if (data && !o.onData(data.trimStart()))
              throw new Error('Folgenummer des Upstreams gesprungen');
          }
          if (buf.length > MAX_EVENT) throw new Error('Upstream-Nachricht zu lang');
        }
      } finally {
        clearInterval(watch);
        if (Date.now() - since >= 30_000) delay = 1_000;
      }
      throw new Error('Upstream beendet');
    } catch (e) {
      if (o.signal.aborted) return;
      const msg = idle
        ? `Upstream stumm (> ${o.idleMs} ms ohne Daten)`
        : e instanceof Error
          ? e.message
          : String(e);
      o.onDown(msg, connected, idle);
      connected = false;
      await new Promise<void>((r) => {
        const t = setTimeout(r, delay);
        t.unref();
        o.signal.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
      });
      delay = Math.min(30_000, delay * 2);
    } finally {
      o.signal.removeEventListener('abort', abort);
      conn.abort();
    }
  }
}
