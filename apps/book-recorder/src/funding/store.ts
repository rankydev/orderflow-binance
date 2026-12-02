// Datenbankzugriff des funding-recorders (Rolle of_oi, Rechte aus Migration 0021): funding_rate
// (SELECT, INSERT … ON CONFLICT DO NOTHING), funding_month und symbol (SELECT).
//
// Anders als der oi-recorder hält er KEINE dauerhafte Verbindung: Sätze kommen nur alle paar Stunden,
// und of_oi hat CONNECTION LIMIT 2 (eine davon belegt der oi-recorder). Je Durchgang eine kurze
// Verbindung; Einfügen in einer Transaktion mit Transaktions-Advisory-Lock (zwei gleichzeitige Läufe
// schreiben nacheinander; ON CONFLICT DO NOTHING macht Wiederholungen unschädlich).
import type { DbConfig, FundingRow, SymbolSpec } from '@orderflow/core';
import { connect, type Sql } from '@orderflow/db';

export const FUNDING_LOCK_KEY = 7_042_031;

export interface FundingLast {
  ts: number;
  intervalH: number;
}

export interface FundingInsert {
  inserted: number;
  /** schon vorhandene Zeilen mit anderem Satz (bleiben unverändert; Archiv hat Vorrang) */
  differing: number;
}

export interface FundingSink {
  last(symId: number): Promise<FundingLast | null>;
  insert(symId: number, rows: readonly FundingRow[]): Promise<FundingInsert>;
}

const canon = (s: string) => {
  if (!s.includes('.')) return s;
  const t = s.replace(/0+$/, '').replace(/\.$/, '');
  return t === '-0' ? '0' : t;
};

export class FundingStore implements FundingSink {
  private readonly cfg: DbConfig;
  connects = 0;

  constructor(cfg: DbConfig) {
    this.cfg = cfg;
  }

  private async with<T>(fn: (sql: Sql) => Promise<T>): Promise<T> {
    const sql = connect(this.cfg, this.cfg.database, {
      applicationName: 'orderflow-funding-recorder',
    });
    this.connects++;
    try {
      return await fn(sql);
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  /** Grund, warum die Rolle zu viel darf, oder null (wie OiStore.elevatedRole). */
  elevatedRole(): Promise<string | null> {
    return this.with(async (sql) => {
      const [r] = await sql`
        SELECT current_user AS u, r.rolsuper AS su,
               EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'of_admin')
                 AND pg_has_role(current_user, 'of_admin', 'MEMBER') AS admin,
               has_schema_privilege(current_user, 'public', 'CREATE') AS ddl,
               has_table_privilege(current_user, 'funding_rate', 'UPDATE,DELETE,TRUNCATE') AS upd
          FROM pg_roles r WHERE r.rolname = current_user`;
      if (!r) return 'Rolle unbekannt';
      if (r.su) return `${r.u as string} ist Superuser`;
      if (r.admin) return `${r.u as string} ist of_admin oder Mitglied davon`;
      if (r.ddl) return `${r.u as string} darf im Schema public Objekte anlegen`;
      if (r.upd) return `${r.u as string} darf funding_rate ändern/löschen (nur of_oi verwenden)`;
      return null;
    });
  }

  checkSymbols(specs: readonly SymbolSpec[]): Promise<void> {
    return this.with(async (sql) => {
      const [t] = await sql`SELECT to_regclass('funding_rate') IS NOT NULL AS ok`;
      if (!t?.ok) throw new Error('Tabelle funding_rate fehlt – Migration 0021 anwenden');
      for (const spec of specs) {
        const [row] = await sql`SELECT name FROM symbol WHERE sym_id = ${spec.symId}`;
        if (!row || row.name !== spec.name)
          throw new Error(
            `Tabelle symbol (sym_id ${spec.symId}) fehlt oder passt nicht zu ${spec.name}: ${JSON.stringify(row ?? null)}`,
          );
      }
    });
  }

  last(symId: number): Promise<FundingLast | null> {
    return this.with(async (sql) => {
      const [r] = await sql`
        SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, interval_h
          FROM funding_rate WHERE sym_id = ${symId} ORDER BY ts DESC LIMIT 1`;
      return r ? { ts: Number(r.ts), intervalH: Number(r.interval_h) } : null;
    });
  }

  insert(symId: number, rows: readonly FundingRow[]): Promise<FundingInsert> {
    if (!rows.length) return Promise.resolve({ inserted: 0, differing: 0 });
    for (const r of rows)
      if (r.intervalH === null)
        throw new Error(`Intervall fehlt bei ${new Date(r.ts).toISOString()}`);
    return this.with((sql) =>
      sql.begin(async (tx) => {
        await tx`SET LOCAL lock_timeout = '5s'`;
        await tx`SELECT pg_advisory_xact_lock(${FUNDING_LOCK_KEY})`;
        const ts = rows.map((r) => new Date(r.ts));
        const have = await tx`
          SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, rate::text AS rate
            FROM funding_rate WHERE sym_id = ${symId} AND ts = ANY(${ts}::timestamptz[])`;
        const by = new Map(rows.map((r) => [r.ts, r.rate]));
        const differing = have.filter(
          (h) => by.get(Number(h.ts)) !== canon(h.rate as string),
        ).length;
        const n = await tx`
          INSERT INTO funding_rate (sym_id, ts, calc_time, rate, interval_h, mark_price, src)
          SELECT ${symId}, t, c, v, h, m, 2
            FROM unnest(${ts}::timestamptz[], ${rows.map((r) => new Date(r.calcTime))}::timestamptz[],
                        ${rows.map((r) => r.rate)}::numeric[], ${rows.map((r) => r.intervalH)}::smallint[],
                        ${rows.map((r) => r.markPrice)}::numeric[]) AS u(t, c, v, h, m)
          ON CONFLICT (sym_id, ts) DO NOTHING`;
        return { inserted: n.count, differing };
      }),
    );
  }
}
