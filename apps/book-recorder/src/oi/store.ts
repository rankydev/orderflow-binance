// Datenbankzugriff des oi-recorders (Rolle of_oi): nur oi_5m (SELECT, INSERT … ON CONFLICT DO NOTHING),
// oi_day (SELECT) und symbol (SELECT). Session-Advisory-Lock gegen einen Doppelstart; geht die
// Verbindung verloren (z. B. DB-Neustart), wird vor dem nächsten Schreiben neu verbunden und der Lock
// neu genommen – hält ihn inzwischen ein anderer Prozess, ist das ein harter Fehler.
import { unitString, type DbConfig, type SymbolSpec } from '@orderflow/core';
import { connect, type Sql } from '@orderflow/db';
import type { OiPoint } from './rest.ts';

export const OI_LOCK_KEY = 7_042_028;

export class LockLostError extends Error {
  override name = 'LockLostError';
}

export interface OiSink {
  open(): Promise<void>;
  close(): Promise<void>;
  /** jüngster gespeicherter Punkt (beliebige Quelle) oder null */
  lastTs(symId: number): Promise<number | null>;
  /** fügt ein, vorhandene Slots bleiben unverändert; liefert die Zahl neu eingefügter Zeilen */
  insert(symId: number, pts: readonly OiPoint[]): Promise<number>;
}

export class OiStore implements OiSink {
  private sql: Sql | null = null;
  private readonly cfg: DbConfig;
  reconnects = 0;

  constructor(cfg: DbConfig) {
    this.cfg = cfg;
  }

  private get db(): Sql {
    if (!this.sql) throw new Error('OiStore nicht geöffnet');
    return this.sql;
  }

  async open(): Promise<void> {
    this.sql = connect(this.cfg, this.cfg.database, { applicationName: 'orderflow-oi-recorder' });
    const [l] = await this.db`SELECT pg_try_advisory_lock(${OI_LOCK_KEY}) AS ok`;
    if (!l?.ok) {
      await this.sql.end();
      this.sql = null;
      throw new LockLostError('Ein anderer oi-recorder hält den oi-Lock; Abbruch');
    }
  }

  async close(): Promise<void> {
    const s = this.sql;
    this.sql = null;
    await s?.end({ timeout: 5 });
  }

  /** Lock noch auf dieser Sitzung? Sonst (Verbindung verloren) neu verbinden und neu sperren. */
  async ensure(): Promise<void> {
    if (this.sql) {
      try {
        const [r] = await this.db`
          SELECT count(*)::int AS n FROM pg_locks
           WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND objid = ${OI_LOCK_KEY} AND granted`;
        if (r?.n === 1) return;
      } catch {
        // Verbindung weg → unten neu
      }
      await this.close().catch(() => {});
    }
    this.reconnects++;
    await this.open();
  }

  async elevatedRole(): Promise<string | null> {
    const [r] = await this.db`
      SELECT current_user AS u, r.rolsuper AS su,
             EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'of_admin')
               AND pg_has_role(current_user, 'of_admin', 'MEMBER') AS admin,
             has_schema_privilege(current_user, 'public', 'CREATE') AS ddl,
             has_table_privilege(current_user, 'oi_5m', 'UPDATE,DELETE,TRUNCATE') AS upd
        FROM pg_roles r WHERE r.rolname = current_user`;
    if (!r) return 'Rolle unbekannt';
    if (r.su) return `${r.u as string} ist Superuser`;
    if (r.admin) return `${r.u as string} ist of_admin oder Mitglied davon`;
    if (r.ddl) return `${r.u as string} darf im Schema public Objekte anlegen`;
    if (r.upd) return `${r.u as string} darf oi_5m ändern/löschen (nur of_oi verwenden)`;
    return null;
  }

  async checkSymbol(spec: SymbolSpec): Promise<void> {
    const [row] = await this.db`
      SELECT name, qty_unit::text AS qu, qty_decimals FROM symbol WHERE sym_id = ${spec.symId}`;
    if (
      !row ||
      row.name !== spec.name ||
      row.qu !== unitString(spec.qtyDecimals) ||
      row.qty_decimals !== spec.qtyDecimals
    )
      throw new Error(
        `Tabelle symbol (sym_id ${spec.symId}) fehlt oder passt nicht zu ${spec.name}: ${JSON.stringify(row ?? null)}`,
      );
  }

  /** Letzter Tag mit Archivdaten (oi_day status ok) – nur für Health/Meldungen. */
  async archiveUntil(symId: number): Promise<string | null> {
    const [r] = await this
      .db`SELECT max(day)::text AS d FROM oi_day WHERE sym_id = ${symId} AND status = 'ok'`;
    return (r?.d as string | null) ?? null;
  }

  async lastTs(symId: number): Promise<number | null> {
    await this.ensure();
    const [r] = await this.db`SELECT max(ts) AS t FROM oi_5m WHERE sym_id = ${symId}`;
    return r?.t ? (r.t as Date).getTime() : null;
  }

  async insert(symId: number, pts: readonly OiPoint[]): Promise<number> {
    if (!pts.length) return 0;
    await this.ensure();
    // Lock-Prüfung und Einfügen in EINER Transaktion: verbindet der Client zwischen ensure() und dem
    // INSERT neu, schriebe er sonst ohne Lock
    return this.db.begin(async (tx) => {
      const [l] = await tx`
        SELECT count(*)::int AS n FROM pg_locks
         WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND objid = ${OI_LOCK_KEY} AND granted`;
      if (l?.n !== 1)
        throw new Error(
          'oi-Lock auf dieser Verbindung nicht gehalten (neu verbunden?) – Wiederholung',
        );
      const n = await tx`
        INSERT INTO oi_5m (sym_id, ts, oi, oi_val, src)
        SELECT ${symId}, t, o, v, 2
          FROM unnest(${pts.map((p) => new Date(p.ts))}::timestamptz[], ${pts.map((p) => String(p.oi))}::bigint[],
                      ${pts.map((p) => p.oiVal)}::numeric[]) AS u(t, o, v)
        ON CONFLICT (sym_id, ts) DO NOTHING`;
      return n.count;
    });
  }
}
