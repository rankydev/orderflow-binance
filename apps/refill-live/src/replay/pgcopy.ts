// Leser für PostgreSQL-COPY im Binärformat (`COPY … TO … (FORMAT binary)`), wie die lokalen Buch-Exporte
// (~/.cache/orderflow-binance/refill-dev/*.bin). Nur lesend, gestreamt in Stücken: je Zeile die Felder als
// Ausschnitte des Lesepuffers (nur während des Rückrufs gültig) und ihre absoluten Dateiversätze – so kann ein
// Index großer bytea-Felder gebaut und später per Versatz gelesen werden, ohne die Datei im Speicher zu halten.
import { closeSync, openSync, readSync } from 'node:fs';

const MAGIC = Buffer.from('PGCOPY\n\xff\r\n\0', 'latin1');
/** 2000-01-01T00:00:00Z in ms (Bezugspunkt von timestamptz im Binärformat) */
const PG_EPOCH_MS = 946_684_800_000;

export interface PgField {
  /** Ausschnitt des Puffers (nur während des Rückrufs gültig); null = SQL NULL */
  buf: Buffer | null;
  /** absoluter Dateiversatz der Feldbytes */
  off: number;
}

/** Liest alle Zeilen der Datei; `chunk` = Lesegröße (wächst bei Bedarf für sehr große Felder). */
export function readPgCopy(
  path: string,
  onRow: (fields: PgField[]) => void,
  chunk = 4 << 20,
): number {
  const fd = openSync(path, 'r');
  try {
    let buf = Buffer.alloc(chunk);
    let len = 0; // gültige Bytes im Puffer
    let base = 0; // Dateiversatz von buf[0]
    let eof = false;
    const fill = (need: number, p: number): number => {
      // stellt sicher, dass ab Position p mindestens `need` Bytes im Puffer stehen; liefert das neue p
      if (len - p >= need) return p;
      if (eof) throw new Error(`${path}: unerwartetes Dateiende bei ${base + p}`);
      // Rest an den Anfang schieben
      buf.copy(buf, 0, p, len);
      base += p;
      len -= p;
      p = 0;
      if (need > buf.length) {
        const nb = Buffer.alloc(Math.max(need, buf.length * 2));
        buf.copy(nb, 0, 0, len);
        buf = nb;
      }
      while (len < need) {
        const n = readSync(fd, buf, len, buf.length - len, base + len);
        if (n === 0) {
          eof = true;
          if (len < need) throw new Error(`${path}: unerwartetes Dateiende bei ${base + len}`);
          break;
        }
        len += n;
      }
      return p;
    };
    let p = fill(MAGIC.length + 8, 0);
    if (!buf.subarray(p, p + MAGIC.length).equals(MAGIC)) throw new Error(`${path}: kein PGCOPY`);
    p += MAGIC.length;
    const extLen = buf.readInt32BE(p + 4);
    p += 8;
    p = fill(extLen, p);
    p += extLen;
    let rows = 0;
    for (;;) {
      p = fill(2, p);
      const n = buf.readInt16BE(p);
      p += 2;
      if (n === -1) break;
      // Zeile vollständig in den Puffer holen (rel = Länge relativ zu p; fill verschiebt nur p)
      let rel = 0;
      for (let i = 0; i < n; i++) {
        p = fill(rel + 4, p);
        const l = buf.readInt32BE(p + rel);
        rel += 4;
        if (l > 0) {
          p = fill(rel + l, p);
          rel += l;
        }
      }
      const fields: PgField[] = [];
      let r = p;
      for (let i = 0; i < n; i++) {
        const l = buf.readInt32BE(r);
        r += 4;
        if (l < 0) fields.push({ buf: null, off: base + r });
        else {
          fields.push({ buf: buf.subarray(r, r + l), off: base + r });
          r += l;
        }
      }
      onRow(fields);
      rows++;
      p = r;
    }
    return rows;
  } finally {
    closeSync(fd);
  }
}

export const pg = {
  i16: (f: PgField): number => f.buf!.readInt16BE(0),
  i32: (f: PgField): number => f.buf!.readInt32BE(0),
  i64: (f: PgField): number => Number(f.buf!.readBigInt64BE(0)),
  /** timestamptz → ms (Exporte haben ms-Auflösung) */
  ts: (f: PgField): number => Math.round(Number(f.buf!.readBigInt64BE(0)) / 1000) + PG_EPOCH_MS,
  tsOrNull: (f: PgField): number | null => (f.buf ? pg.ts(f) : null),
  text: (f: PgField): string => f.buf!.toString('utf8'),
  /** jsonb im Binärformat: Versionsbyte 1, dann Text */
  jsonb: (f: PgField): unknown => (f.buf ? JSON.parse(f.buf.subarray(1).toString('utf8')) : null),
  bytes: (f: PgField): Uint8Array => new Uint8Array(f.buf!),
};

/** Liest `len` Bytes ab Versatz `off` (für indizierte bytea-Felder). */
export function readAt(fd: number, off: number, len: number): Uint8Array {
  const b = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, b, got, len - got, off + got);
    if (n === 0) throw new Error(`readAt: Dateiende bei ${off + got}`);
    got += n;
  }
  return new Uint8Array(b.buffer, b.byteOffset, b.length);
}
