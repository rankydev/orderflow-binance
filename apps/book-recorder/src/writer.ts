// Datenbank-Schreiber des Orderbuch-Recorders (Rolle of_book, eigene Sitzung, eigener Advisory-Lock
// – keine geteilten Sperren mit Trade-Recorder oder Importer; er berührt nur die Tabellen aus 0018).
//
// Schreibpfad: Ausgaben des Recorders werden nur eingereiht (kein await im Datenpfad); ein Takt
// (Standard 1 s) schreibt alles Eingereihte in EINER Transaktion, gleichartige Einträge gebündelt.
// Jede Anweisung ist idempotent (ON CONFLICT DO NOTHING bzw. Upsert), eine Wiederholung nach einem
// Fehler schreibt also nichts doppelt. DB nicht erreichbar: Einträge bleiben in der Warteschlange
// (Wiederholung mit Backoff bis 30 s). Rückstau-Grenze (Bytes): darüber werden zuerst die ältesten
// Rohdaten (book_diff/book_snap) verworfen, dann Minutenwerte, zuletzt Liquidationen – jeweils mit
// Meldung an den Recorder, der daraus eine Lücke (book_gap) macht. Lücken und Status sind klein und
// werden nie verworfen.
import { unitString, type DbConfig, type MinuteRow, type SymbolSpec } from '@orderflow/core';
import { connect, type Sql } from '@orderflow/db';
import type { TransactionSql } from 'postgres';
import type { LiqEvent } from './binance.ts';
import type { BookSink, DiffBlockRow, GapStream, SnapRow } from './symbolbook.ts';

export const BOOK_LOCK_KEY = 7_042_027;

type Item =
  | { k: 'diff'; symId: number; t: number; bytes: number; row: DiffBlockRow }
  | { k: 'snap'; symId: number; t: number; bytes: number; row: SnapRow }
  | { k: 'min'; symId: number; t: number; bytes: number; rows: MinuteRow[]; h: number }
  | { k: 'liq'; symId: number; t: number; bytes: number; ev: LiqEvent }
  | {
      k: 'gap';
      symId: number;
      t: number;
      bytes: number;
      stream: GapStream;
      from: number;
      to: number | null;
      reason: string | null;
      detail: Record<string, unknown> | null;
    };

export interface WriterOptions {
  maxQueueBytes: number;
  flushMs?: number;
  log?: (msg: string, f?: Record<string, unknown>) => void;
  onDiffDropped?: (symId: number, fromMs: number) => void;
  onMinuteDropped?: (symId: number, fromMs: number, toMs: number) => void;
  onLiqDropped?: (symId: number, fromMs: number, toMs: number) => void;
  /** Zeilenhöhe (price_unit) je sym_id, für book_1m.h */
  rowPx: (symId: number) => number;
  /**
   * Höchstalter für Minuten und Liquidationen (Standard 3 Tage = Columnstore-Frist 4 Tage − 1 Tag
   * Marge): ältere werden nie gesendet, sondern als Lücke gemeldet – ein (auch wirkungsloser)
   * INSERT in einen komprimierten Chunk machte ihn „teilweise komprimiert".
   */
  maxRowAgeMs?: number;
  now?: () => number;
  /**
   * sym_ids, für die der Wasserstand der Liquidationen (book_status.liq_written, Migration 0019)
   * geschrieben wird; leer/fehlt = nicht schreiben (z. B. Schema vor 0019).
   */
  liqSymIds?: number[];
}

/**
 * Empfangsreserve des Wasserstands: eine Liquidation mit Zeit T kommt spätestens so viel später an
 * (gemessen E − T ≈ 1–5 ms plus Netz und Verarbeitung); der Wasserstand liegt so weit vor der Entnahme.
 */
export const LIQ_WATERMARK_MARGIN_MS = 2_000;
/** Ohne Einträge wird der Wasserstand höchstens so oft (ms) in einer eigenen Transaktion fortgeschrieben. */
export const LIQ_WATERMARK_IDLE_MS = 5_000;
/** Abstand des Wasserstands zur Engine-Zeit der zuletzt verarbeiteten Liquidations-Nachricht. */
// 2 s: forceOrder bündelt je 1 s (das gemeldete Ereignis kann bis ≈ 1 s vor seinem E liegen), und die
// Reihenfolge über die Ströme der Verbindung (forceOrder, markPrice) ist nicht garantiert
export const LIQ_WATERMARK_E_MARGIN_MS = 2_000;

export const MAX_ROW_AGE_MS = 3 * 86_400_000;

const ms = (t: number) => new Date(t);

export class BookWriter implements BookSink {
  private sql: Sql | null = null;
  private readonly cfg: DbConfig;
  private readonly o: WriterOptions;
  private queue: Item[] = [];
  queueBytes = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private backoff = 0;
  private stopped = false;
  writes = 0;
  writeMsMax = 0;
  writeMsTotal = 0;
  errors = 0;
  lastError: string | null = null;
  lastErrorAt = 0;
  lastOkAt = 0;
  dropped = { diff: 0, snap: 0, min: 0, liq: 0, poison: 0, stale: 0 };
  rows = { diff: 0, snap: 0, min: 0, liq: 0, gap: 0 };
  queueMaxBytes = 0;

  constructor(cfg: DbConfig, o: WriterOptions) {
    this.cfg = cfg;
    this.o = o;
  }

  get db(): Sql {
    if (!this.sql) throw new Error('BookWriter nicht geöffnet');
    return this.sql;
  }

  get queued(): number {
    return this.queue.length;
  }

  oldestQueuedAgeMs(now = Date.now()): number {
    return this.queue.length ? now - this.queue[0]!.t : 0;
  }

  async open(): Promise<void> {
    this.sql = connect(this.cfg, this.cfg.database, { applicationName: 'orderflow-book-recorder' });
    const [l] = await this.db`SELECT pg_try_advisory_lock(${BOOK_LOCK_KEY}) AS ok`;
    if (!l?.ok) {
      await this.sql.end();
      this.sql = null;
      throw new Error('Ein anderer Book-Recorder hält den Book-Lock; Abbruch');
    }
  }

  /** Erhöhte Rechte der Sitzung (Superuser, of_admin, CREATE im Schema) → Grund, sonst null. */
  async elevatedRole(): Promise<string | null> {
    const [r] = await this.db`
      SELECT current_user AS u, r.rolsuper AS su,
             EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'of_admin')
               AND pg_has_role(current_user, 'of_admin', 'MEMBER') AS admin,
             has_schema_privilege(current_user, 'public', 'CREATE') AS ddl
        FROM pg_roles r WHERE r.rolname = current_user`;
    if (!r) return 'Rolle unbekannt';
    if (r.su) return `${r.u as string} ist Superuser`;
    if (r.admin) return `${r.u as string} ist of_admin oder Mitglied davon`;
    if (r.ddl) return `${r.u as string} darf im Schema public Objekte anlegen`;
    return null;
  }

  /** Symbolzeile muss existieren (legt der Importer/Trade-Recorder an) und zu den Einheiten passen. */
  async checkSymbol(spec: SymbolSpec): Promise<void> {
    const [row] = await this.db`
      SELECT name, price_unit::text AS pu, price_decimals, tick_ref_units, qty_unit::text AS qu, qty_decimals
        FROM symbol WHERE sym_id = ${spec.symId}`;
    if (
      !row ||
      row.name !== spec.name ||
      row.pu !== unitString(spec.priceDecimals) ||
      row.price_decimals !== spec.priceDecimals ||
      row.tick_ref_units !== spec.tickRefUnits ||
      row.qu !== unitString(spec.qtyDecimals) ||
      row.qty_decimals !== spec.qtyDecimals
    ) {
      throw new Error(
        `Tabelle symbol (sym_id ${spec.symId}) fehlt oder passt nicht zu den Einheiten für ${spec.name}: ${JSON.stringify(row ?? null)}`,
      );
    }
  }

  /** Aufbewahrung der Rohdaten (Tage) anwenden, falls abweichend; liefert den Stand danach. */
  async applyRetention(days: number): Promise<{ before: number | null; after: number }> {
    const [c] = await this.db`SELECT of_book_retention_days() AS d`;
    const before = (c?.d as number | null) ?? null;
    if (before === days) return { before, after: days };
    const [r] = await this.db`SELECT of_book_set_retention(${days}) AS d`;
    return { before, after: r!.d as number };
  }

  /** Stand je Symbol beim Start: zuletzt geschrieben, offene book-Lücke, Aufzeichnungsbeginn. */
  async startState(symId: number): Promise<{
    lastWritten: number | null;
    recordingSince: number | null;
    openBookGap: number | null;
    openLiqGap: number | null;
    liqWritten: number | null;
  }> {
    const [s] = this.o.liqSymIds?.length
      ? await this
          .db`SELECT last_written, recording_since, liq_written FROM book_status WHERE sym_id = ${symId}`
      : await this
          .db`SELECT last_written, recording_since, NULL AS liq_written FROM book_status WHERE sym_id = ${symId}`;
    const gaps = await this.db`
      SELECT stream, from_ts FROM book_gap WHERE sym_id = ${symId} AND to_ts IS NULL AND stream IN ('book', 'liq')
       ORDER BY from_ts`;
    const g = (st: string) => {
      const x = gaps.find((r) => r.stream === st);
      return x ? (x.from_ts as Date).getTime() : null;
    };
    return {
      lastWritten: s?.last_written ? (s.last_written as Date).getTime() : null,
      recordingSince: s?.recording_since ? (s.recording_since as Date).getTime() : null,
      liqWritten: s?.liq_written ? (s.liq_written as Date).getTime() : null,
      openBookGap: g('book'),
      openLiqGap: g('liq'),
    };
  }

  /** Teilweise komprimierte Chunks der eigenen Tabellen (book_1m, liq_event) – nie normal. */
  async partialBookChunks(): Promise<string[]> {
    const rows = await this.db`
      SELECT format('%I.%I', c.chunk_schema, c.chunk_name) AS c
        FROM timescaledb_information.chunks c
        JOIN _timescaledb_catalog.chunk k
          ON k.relid = format('%I.%I', c.chunk_schema, c.chunk_name)::regclass
       WHERE c.hypertable_schema = 'public' AND c.hypertable_name IN ('book_1m', 'liq_event')
         AND (k.status & 8) <> 0
       ORDER BY 1`;
    return rows.map((r) => r.c as string);
  }

  /** Start zählen (Absturzschleife): liefert die Starts in Folge mit < 10 min Abstand. */
  async registerStart(symId: number): Promise<number> {
    const [r] = await this.db`
      INSERT INTO book_status (sym_id, last_start, recent_starts) VALUES (${symId}, now(), 1)
      ON CONFLICT (sym_id) DO UPDATE SET
        recent_starts = CASE WHEN book_status.last_start > now() - interval '10 minutes'
                             THEN book_status.recent_starts + 1 ELSE 1 END,
        last_start = now()
      RETURNING recent_starts`;
    return r!.recent_starts as number;
  }

  async resetStarts(symId: number): Promise<void> {
    await this.db`UPDATE book_status SET recent_starts = 0 WHERE sym_id = ${symId}`;
  }

  /**
   * Offene Lücken eines früheren Laufs bereinigen: diff/1m schließen (die book-Lücke übernimmt);
   * von mehreren offenen book- bzw. liq-Lücken bleibt nur die früheste offen.
   */
  async closeStaleGaps(symId: number, at: number): Promise<number> {
    const r = await this.db`
      UPDATE book_gap g SET to_ts = greatest(g.from_ts, ${ms(at)})
       WHERE g.sym_id = ${symId} AND g.to_ts IS NULL
         AND (g.stream IN ('diff', '1m')
              OR EXISTS (SELECT 1 FROM book_gap e WHERE e.sym_id = g.sym_id AND e.stream = g.stream
                           AND e.to_ts IS NULL AND e.from_ts < g.from_ts))`;
    return r.count;
  }

  // ---- Senke (nur einreihen) ----
  private push(it: Item): void {
    this.queue.push(it);
    this.queueBytes += it.bytes;
    this.queueMaxBytes = Math.max(this.queueMaxBytes, this.queueBytes);
    if (this.queueBytes > this.o.maxQueueBytes) this.shed();
  }

  diffBlock(b: DiffBlockRow): void {
    this.push({ k: 'diff', symId: b.symId, t: b.t0, bytes: b.data.length + 200, row: b });
  }
  snapshot(s: SnapRow): void {
    this.push({ k: 'snap', symId: s.symId, t: s.snap.T, bytes: s.data.length + 200, row: s });
  }
  private stale(t: number): boolean {
    return t < (this.o.now ?? Date.now)() - (this.o.maxRowAgeMs ?? MAX_ROW_AGE_MS);
  }

  minuteRows(symId: number, ts: number, rows: MinuteRow[]): void {
    if (!rows.length) return;
    if (this.stale(ts)) {
      this.dropped.stale++;
      this.o.onMinuteDropped?.(symId, ts, ts + 60_000);
      return;
    }
    this.push({
      k: 'min',
      symId,
      t: ts,
      bytes: rows.length * 120 + 200,
      rows,
      h: this.o.rowPx(symId),
    });
  }
  liq(symId: number, ev: LiqEvent): void {
    if (this.stale(ev.T)) {
      this.dropped.stale++;
      this.o.onLiqDropped?.(symId, ev.T, ev.T);
      return;
    }
    this.push({ k: 'liq', symId, t: ev.T, bytes: 300, ev });
  }
  gapOpen(
    symId: number,
    stream: GapStream,
    fromMs: number,
    reason: string,
    detail?: Record<string, unknown>,
  ): void {
    this.push({
      k: 'gap',
      symId,
      t: fromMs,
      bytes: 200,
      stream,
      from: fromMs,
      to: null,
      reason,
      detail: detail ?? null,
    });
  }
  gapClose(symId: number, stream: GapStream, fromMs: number, toMs: number): void {
    this.push({
      k: 'gap',
      symId,
      t: fromMs,
      bytes: 100,
      stream,
      from: fromMs,
      to: Math.max(toMs, fromMs),
      reason: null,
      detail: null,
    });
  }

  /** Rückstau: nach Priorität verwerfen, bis wieder unter 80 % der Grenze. */
  private shed(): void {
    const target = this.o.maxQueueBytes * 0.8;
    for (const kinds of [['diff', 'snap'], ['min'], ['liq']] as const) {
      if (this.queueBytes <= target) return;
      const keep: Item[] = [];
      const firstDrop = new Map<number, number>();
      const lastDrop = new Map<number, number>();
      for (const it of this.queue) {
        if (this.queueBytes > target && (kinds as readonly string[]).includes(it.k)) {
          this.queueBytes -= it.bytes;
          this.dropped[it.k as 'diff' | 'snap' | 'min' | 'liq']++;
          if (!firstDrop.has(it.symId)) firstDrop.set(it.symId, it.t);
          lastDrop.set(it.symId, it.k === 'min' ? it.t + 60_000 : it.t);
          continue;
        }
        keep.push(it);
      }
      this.queue = keep;
      for (const [sym, from] of firstDrop) {
        const to = lastDrop.get(sym)!;
        this.o.log?.('BACKLOG: dropped queued rows', {
          symId: sym,
          kinds,
          from: new Date(from).toISOString(),
        });
        if (kinds[0] === 'diff') this.o.onDiffDropped?.(sym, from);
        else if (kinds[0] === 'min') this.o.onMinuteDropped?.(sym, from, to);
        else this.o.onLiqDropped?.(sym, from, to);
      }
    }
  }

  start(): void {
    this.stopped = false;
    const loop = () => {
      if (this.stopped) return;
      this.flushing = this.flush().finally(() => {
        this.flushing = null;
        if (!this.stopped) this.timer = setTimeout(loop, this.backoff || (this.o.flushMs ?? 1000));
      });
    };
    this.timer = setTimeout(loop, this.o.flushMs ?? 1000);
  }

  /**
   * Wasserstand einschalten, wenn das Schema ihn kennt (Migration 0019); liefert, ob er geschrieben
   * wird. Ohne 0019 läuft alles wie vorher (die API fällt dann auf „jetzt − 3 s" zurück).
   */
  async enableLiqWatermark(symIds: number[]): Promise<boolean> {
    const [r] = await this.db`
      SELECT EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_name = 'book_status' AND column_name = 'liq_written') AS ok`;
    this.o.liqSymIds = r?.ok ? [...symIds] : [];
    return !!r?.ok;
  }

  /**
   * Engine-Zeit E der zuletzt VERARBEITETEN Nachricht der Liquidations-Verbindung (forceOrder und
   * markPrice@1s auf derselben Verbindung) oder null. Deckelt den Wasserstand: nach einem Block der
   * Event-Loop liegen gepufferte Socket-Daten noch ungelesen, während der Flush-Timer schon läuft; und
   * die Uhr des Containers kann gegen die der Engine abweichen.
   */
  liqClock: (() => number | null) | null = null;

  /** Wasserstand der Liquidationen (ms), zuletzt erfolgreich geschrieben; null = noch nie */
  liqWritten: number | null = null;
  private wmAt = 0;

  /** Wasserstand in derselben Transaktion fortschreiben (nie zurück). */
  private async writeWatermark(tx: TransactionSql, t: number): Promise<void> {
    const ids = this.o.liqSymIds ?? [];
    if (!ids.length) return;
    await tx`UPDATE book_status SET liq_written = greatest(coalesce(liq_written, ${ms(t)}), ${ms(t)})
              WHERE sym_id = ANY(${ids}::smallint[])`;
  }

  /** Alles Eingereihte schreiben (eine Transaktion). Fehler → Einträge bleiben, Backoff. */
  async flush(): Promise<void> {
    if (!this.sql) return;
    // Wasserstand: Entnahmezeitpunkt − Reserve; alles bis dahin Empfangene steht in `batch` oder ist
    // schon geschrieben (verworfenes steht als Lücke in der Warteschlange)
    const now = (this.o.now ?? Date.now)();
    const e = this.liqClock?.() ?? null;
    const wm = Math.min(
      now - LIQ_WATERMARK_MARGIN_MS,
      e !== null ? e - LIQ_WATERMARK_E_MARGIN_MS : Number.POSITIVE_INFINITY,
    );
    if (!this.queue.length) {
      // auch ohne Einträge fortschreiben (sonst bliebe der Rand der API stehen)
      if (!this.o.liqSymIds?.length || now - this.wmAt < LIQ_WATERMARK_IDLE_MS) return;
      try {
        await this.db.begin(async (tx) => {
          await this.ensureLock(tx);
          await this.writeWatermark(tx, wm);
        });
        this.wmAt = now;
        this.liqWritten = Math.max(this.liqWritten ?? wm, wm);
        this.backoff = 0;
      } catch (e) {
        this.errors++;
        this.lastError = String((e as Error)?.message ?? e).slice(0, 300);
        this.lastErrorAt = Date.now();
        this.backoff = Math.min(30_000, Math.max(1000, this.backoff * 2));
      }
      return;
    }
    // Wiederholung nach langem Ausfall: zu alte Minuten/Liquidationen nie schreiben (s. maxRowAgeMs)
    const fresh: Item[] = [];
    for (const it of this.queue) {
      if ((it.k === 'min' || it.k === 'liq') && this.stale(it.t)) {
        this.dropped.stale++;
        if (it.k === 'min') this.o.onMinuteDropped?.(it.symId, it.t, it.t + 60_000);
        else this.o.onLiqDropped?.(it.symId, it.t, it.t);
        this.queueBytes -= it.bytes;
      } else fresh.push(it);
    }
    this.queue = fresh;
    if (!this.queue.length) return;
    const batch = this.queue;
    const bytes = this.queueBytes;
    this.queue = [];
    this.queueBytes = 0;
    const t0 = performance.now();
    try {
      await this.db.begin(async (tx) => {
        await this.ensureLock(tx);
        await this.writeItems(tx, batch);
        await this.writeWatermark(tx, wm);
      });
      this.wmAt = now;
      this.liqWritten = Math.max(this.liqWritten ?? wm, wm);
      const d = performance.now() - t0;
      this.writes++;
      this.writeMsTotal += d;
      this.writeMsMax = Math.max(this.writeMsMax, d);
      this.backoff = 0;
      this.lastOkAt = Date.now();
    } catch (e) {
      this.errors++;
      this.lastError = String((e as Error)?.message ?? e).slice(0, 300);
      this.lastErrorAt = Date.now();
      const code = String((e as { code?: unknown }).code ?? '');
      if (/^2[23]/.test(code) && batch.length > 1) {
        // Datenfehler: einzeln schreiben, den schuldigen Eintrag verwerfen (sonst blockiert er alles)
        await this.isolate(batch);
        return;
      }
      if (/^2[23]/.test(code)) {
        this.poison(batch[0]!, this.lastError);
        return;
      }
      // Verbindungs- oder Serverfehler: zurück an den Anfang der Warteschlange
      this.queue = batch.concat(this.queue);
      this.queueBytes += bytes;
      if (this.queueBytes > this.o.maxQueueBytes) this.shed();
      this.backoff = Math.min(30_000, Math.max(1000, this.backoff * 2));
      this.o.log?.('DB write failed, will retry', {
        error: this.lastError,
        queued: this.queue.length,
        backoffMs: this.backoff,
      });
    }
  }

  /** Eintrag mit Datenfehler verwerfen (sonst blockiert er die Warteschlange); als Lücke melden. */
  private poison(it: Item, error: string | null): void {
    this.dropped.poison++;
    this.o.log?.('DB write: dropped poison item', { error, kind: it.k, symId: it.symId });
    if (it.k === 'diff' || it.k === 'snap') this.o.onDiffDropped?.(it.symId, it.t);
    else if (it.k === 'min') this.o.onMinuteDropped?.(it.symId, it.t, it.t + 60_000);
    else if (it.k === 'liq') this.o.onLiqDropped?.(it.symId, it.t, it.t);
  }

  private async isolate(batch: Item[]): Promise<void> {
    for (const it of batch) {
      try {
        await this.db.begin(async (tx) => {
          await this.ensureLock(tx);
          await this.writeItems(tx, [it]);
        });
      } catch (e) {
        const code = String((e as { code?: unknown }).code ?? '');
        if (/^2[23]/.test(code)) {
          this.poison(it, String((e as Error).message));
        } else {
          // Verbindung weg: Rest wieder einreihen
          const i = batch.indexOf(it);
          const rest = batch.slice(i);
          this.queue = rest.concat(this.queue);
          this.queueBytes += rest.reduce((a, x) => a + x.bytes, 0);
          this.backoff = 1000;
          return;
        }
      }
    }
  }

  private async ensureLock(tx: TransactionSql): Promise<void> {
    const [r] = await tx`
      SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
                       AND granted AND classid = 0 AND objid = ${BOOK_LOCK_KEY} AND objsubid = 1) AS held`;
    if (r?.held) return;
    const [t] = await tx`SELECT pg_try_advisory_lock(${BOOK_LOCK_KEY}) AS ok`;
    if (!t?.ok) throw new Error('Book-Lock verloren und von einem anderen Prozess gehalten');
    this.o.log?.('Book-Lock nach Verbindungsneuaufbau neu erworben');
  }

  private async writeItems(tx: TransactionSql, items: Item[]): Promise<void> {
    let i = 0;
    while (i < items.length) {
      const k = items[i]!.k;
      let j = i;
      while (j < items.length && items[j]!.k === k && k !== 'gap') j++;
      if (k === 'gap') j = i + 1;
      const grp = items.slice(i, j);
      if (k === 'diff') await this.writeDiffs(tx, grp as Extract<Item, { k: 'diff' }>[]);
      else if (k === 'snap') await this.writeSnaps(tx, grp as Extract<Item, { k: 'snap' }>[]);
      else if (k === 'min') await this.writeMinutes(tx, grp as Extract<Item, { k: 'min' }>[]);
      else if (k === 'liq') await this.writeLiqs(tx, grp as Extract<Item, { k: 'liq' }>[]);
      else await this.writeGap(tx, grp[0] as Extract<Item, { k: 'gap' }>);
      i = j;
    }
  }

  private async writeDiffs(
    tx: TransactionSql,
    items: Extract<Item, { k: 'diff' }>[],
  ): Promise<void> {
    for (const { row: b } of items) {
      await tx`
        INSERT INTO book_diff (sym_id, ts, u_first, u_last, t_last, n_msg, n_lev, data)
        VALUES (${b.symId}, ${ms(b.t0)}, ${b.uFirst}, ${b.uLast}, ${ms(b.tLast)}, ${b.nMsg}, ${b.nLev},
                ${Buffer.from(b.data.buffer, b.data.byteOffset, b.data.length)})
        ON CONFLICT DO NOTHING`;
      this.rows.diff++;
    }
    const last = new Map<number, number>();
    for (const { row: b } of items) last.set(b.symId, Math.max(last.get(b.symId) ?? 0, b.tLast));
    for (const [sym, t] of last)
      await tx`UPDATE book_status SET last_written = greatest(last_written, ${ms(t)}) WHERE sym_id = ${sym}`;
  }

  private async writeSnaps(
    tx: TransactionSql,
    items: Extract<Item, { k: 'snap' }>[],
  ): Promise<void> {
    for (const { row: s } of items) {
      const x = s.snap;
      await tx`
        INSERT INTO book_snap (sym_id, ts, u, kind, win_lo, win_hi, bid_lo, ask_hi, n_lev, data)
        VALUES (${s.symId}, ${ms(x.T)}, ${x.u}, ${s.kind}, ${x.window.lo}, ${x.window.hi}, ${x.coverage.bidLo},
                ${x.coverage.askHi}, ${x.levels.length}, ${Buffer.from(s.data.buffer, s.data.byteOffset, s.data.length)})
        ON CONFLICT DO NOTHING`;
      this.rows.snap++;
    }
  }

  private async writeMinutes(
    tx: TransactionSql,
    items: Extract<Item, { k: 'min' }>[],
  ): Promise<void> {
    const recs: unknown[] = [];
    for (const it of items)
      for (const r of it.rows)
        recs.push({
          s: it.symId,
          t: r.ts,
          d: r.side,
          p: r.px,
          h: it.h,
          a: r.qms,
          m: r.qMax,
          e: r.qEnd,
          i: r.inc,
          o: r.dec,
          c: r.coverMs,
          x: r.complete,
        });
    await tx`
      INSERT INTO book_1m (sym_id, ts, side, px, h, qms, q_max, q_end, q_inc, q_dec, cover_ms, complete)
      SELECT r.s, 'epoch'::timestamptz + r.t * interval '1 millisecond', r.d, r.p, r.h, r.a, r.m, r.e, r.i, r.o, r.c, r.x
        FROM jsonb_to_recordset(${JSON.stringify(recs)}::text::jsonb)
             AS r(s smallint, t bigint, d smallint, p integer, h integer, a bigint, m bigint, e bigint,
                  i bigint, o bigint, c integer, x boolean)
      ON CONFLICT DO NOTHING`;
    this.rows.min += recs.length;
    // Minutenbeginn (konservativ): eine Absturz-Lücke beginnt nie nach dem echten Datenende
    const last = new Map<number, number>();
    for (const it of items) last.set(it.symId, Math.max(last.get(it.symId) ?? 0, it.t));
    for (const [sym, t] of last)
      await tx`UPDATE book_status SET last_written = greatest(last_written, ${ms(t)}) WHERE sym_id = ${sym}`;
  }

  private async writeLiqs(tx: TransactionSql, items: Extract<Item, { k: 'liq' }>[]): Promise<void> {
    const recs = items.map(({ symId, ev }) => ({
      s: symId,
      t: ev.T,
      d: ev.side,
      p: ev.px,
      q: ev.qty,
      f: ev.filled,
      a: ev.avgPx,
      l: ev.lastQ,
      x: ev.status,
      o: ev.orderType,
      i: ev.tif,
      e: ev.E,
    }));
    await tx`
      INSERT INTO liq_event (sym_id, ts, side, px, qty, filled, avg_px, last_q, status, otype, tif, event_ts)
      SELECT r.s, 'epoch'::timestamptz + r.t * interval '1 millisecond', r.d, r.p, r.q, r.f, r.a::numeric, r.l,
             r.x, r.o, r.i, 'epoch'::timestamptz + r.e * interval '1 millisecond'
        FROM jsonb_to_recordset(${JSON.stringify(recs)}::text::jsonb)
             AS r(s smallint, t bigint, d smallint, p integer, q bigint, f bigint, a text, l bigint,
                  x text, o text, i text, e bigint)
      ON CONFLICT DO NOTHING`;
    this.rows.liq += recs.length;
  }

  private async writeGap(tx: TransactionSql, g: Extract<Item, { k: 'gap' }>): Promise<void> {
    if (g.to === null) {
      await tx`
        INSERT INTO book_gap (sym_id, stream, from_ts, reason, detail)
        VALUES (${g.symId}, ${g.stream}, ${ms(g.from)}, ${g.reason ?? 'unknown'}, ${g.detail ? tx.json(g.detail as never) : null})
        ON CONFLICT (sym_id, stream, from_ts) DO NOTHING`;
    } else {
      // Schließen; fehlt die Zeile (Öffnen verworfen oder anderer Lauf), wird sie angelegt
      await tx`
        INSERT INTO book_gap (sym_id, stream, from_ts, to_ts, reason)
        VALUES (${g.symId}, ${g.stream}, ${ms(g.from)}, ${ms(g.to)}, 'unknown')
        ON CONFLICT (sym_id, stream, from_ts) DO UPDATE SET to_ts = coalesce(book_gap.to_ts, EXCLUDED.to_ts)`;
    }
    this.rows.gap++;
  }

  /** Statuszeile je Symbol (direkt, nicht über die Warteschlange; Fehler nur gezählt). */
  async writeStatus(r: {
    symId: number;
    recordingSince: number | null;
    synced: boolean;
    lastU: number | null;
    diffEnabled: boolean;
    details: unknown;
  }): Promise<void> {
    await this.db`
      INSERT INTO book_status (sym_id, recording_since, synced, last_u, diff_enabled, details, updated_at)
      VALUES (${r.symId}, ${r.recordingSince === null ? null : ms(r.recordingSince)}, ${r.synced}, ${r.lastU},
              ${r.diffEnabled}, ${this.db.json(r.details as never)}, now())
      ON CONFLICT (sym_id) DO UPDATE SET
        recording_since = coalesce(book_status.recording_since, EXCLUDED.recording_since),
        synced = EXCLUDED.synced, last_u = EXCLUDED.last_u, diff_enabled = EXCLUDED.diff_enabled,
        details = EXCLUDED.details, updated_at = now()`;
  }

  /** Beenden: Takt anhalten, Rest schreiben (höchstens timeoutMs), Lock freigeben. */
  async close(timeoutMs = 20_000): Promise<{ left: number }> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const until = Date.now() + timeoutMs;
    // gesamtes Leeren mit hartem Zeitlimit (eine hängende DB hält das Beenden nie auf)
    const drain = (async () => {
      if (this.flushing) await this.flushing;
      while (this.queue.length && Date.now() < until) {
        await this.flush();
        if (this.queue.length) await new Promise((r) => setTimeout(r, 500));
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      drain.then(
        () => false,
        () => false,
      ),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(true), timeoutMs + 1000))),
    ]);
    clearTimeout(timer);
    if (timedOut) this.o.log?.('writer close: Zeitlimit erreicht', { left: this.queue.length });
    const left = this.queue.length;
    if (this.sql) {
      const db = this.sql;
      this.sql = null;
      await Promise.race([
        db`SELECT pg_advisory_unlock(${BOOK_LOCK_KEY})`.catch(() => {}),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
      await db.end({ timeout: 5 }).catch(() => {});
    }
    return { left };
  }
}
