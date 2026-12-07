// Nachrechnen gespeicherter Episoden auf einem zweiten, unabhängigen Weg (Prüfung R1): Buch mit dem Werkzeug von
// book-check (snapBefore + Blöcke + reconstructAt, apps/book-recorder) zu den Zeitpunkten „streng vor t0" und
// „nach der ersten Nachricht ≥ t_last + 1,1 s", Trades direkt aus der Vision-Datei. Vergleicht V0, V1(1 s), G,
// n_trades, a_first/a_last und Xmax(10 s) mit der Tabelle. Nur lesend; Verbindung als of_admin (OF_DB_*).
//   node apps/refill/scripts/check-episodes.ts <dataDir> <SYMBOL> <YYYY-MM-DD> [Anzahl=20] [Startwert=1]
import { getSymbol, parseConfig } from '@orderflow/core';
import { connect } from '@orderflow/db';
import { reconstructAt } from '../../book-recorder/src/replay.ts';
import { loadBlocks, snapBefore } from '../../book-recorder/src/store.ts';
import { newTradeStats, tradeEvents } from '../src/trade-source.ts';

const [dataDir, sym, day, nArg, seedArg] = process.argv.slice(2);
const spec = getSymbol(sym!);
const cfg = parseConfig(process.env).db;
const sql = connect(cfg, cfg.database, { applicationName: 'refill-check' });
const D = Date.parse(`${day}T00:00:00Z`);
const n = Number(nArg ?? 20);
let seed = Number(seedArg ?? 1);
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
try {
  // Stichprobe gültiger Episoden über den Tag (ohne Lücken-/Coverage-Kennzeichen), dazu die größten
  const rows = await sql`
    SELECT (extract(epoch FROM t0) * 1000)::bigint AS t0, (extract(epoch FROM t_last) * 1000)::bigint AS tl,
           side, px, g, n_trades, a_first, a_last, v0, v1_1, x10, cls, flags
      FROM refill_episode WHERE sym_id = ${spec.symId} AND t0 >= ${new Date(D)} AND t0 < ${new Date(D + 86_400_000)}
       AND flags & (1 | 2 | 4 | 8 | 256 | 512) = 0 ORDER BY t0`;
  const pick = new Set<number>();
  while (pick.size < Math.min(n, rows.length)) pick.add(Math.floor(rnd() * rows.length));
  let ok = 0;
  const bad: unknown[] = [];
  for (const i of [...pick].sort((a, b) => a - b)) {
    const r = rows[i]!;
    const t0 = Number(r.t0);
    const tl = Number(r.tl);
    const P = Number(r.px);
    const side = Number(r.side) as 1 | 2;
    const s = await snapBefore(sql, spec.symId, t0 - 1);
    if (!s) throw new Error('kein Schnappschuss');
    const msgs = (await loadBlocks(sql, spec.symId, s.snap.T, tl + 15_000)).flat();
    const lv = (snap: ReturnType<typeof reconstructAt>) =>
      snap.levels.find((l) => l.side === side && l.px === P)?.q ?? 0;
    const v0 = lv(reconstructAt(s.snap, msgs, t0 - 1));
    const tm = msgs.find((m) => m.u > s.snap.u && m.T >= tl + 1_100)?.T;
    const v1 = tm === undefined ? null : lv(reconstructAt(s.snap, msgs, tm));
    let g = 0;
    let cnt = 0;
    let a0 = -1;
    let a1 = -1;
    let mx = -Infinity;
    let mn = Infinity;
    for await (const t of tradeEvents(
      spec,
      t0,
      tl + 10_001,
      { dataDir: dataDir!, workDir: '/tmp', download: false },
      newTradeStats(),
    )) {
      if (t.T <= tl && t.px === P && t.m === (side === 1)) {
        g += t.q;
        cnt++;
        if (a0 < 0) a0 = t.a;
        a1 = t.a;
      }
      mx = Math.max(mx, t.px);
      mn = Math.min(mn, t.px);
    }
    const x10 = Math.floor(Math.max(0, side === 2 ? mx - P : P - mn) / spec.tickRefUnits);
    const ours = { v0, v1, g, cnt, a0, a1, x10 };
    const stored = {
      v0: Number(r.v0),
      v1: r.v1_1 === null ? null : Number(r.v1_1),
      g: Number(r.g),
      cnt: Number(r.n_trades),
      a0: Number(r.a_first),
      a1: Number(r.a_last),
      x10: Number(r.x10),
    };
    if (JSON.stringify(ours) === JSON.stringify(stored)) ok++;
    else bad.push({ t0: new Date(t0).toISOString(), side, px: P, ours, stored });
  }
  console.log(
    JSON.stringify(
      { symbol: sym, day, rows: rows.length, checked: pick.size, equal: ok, differ: bad },
      null,
      1,
    ),
  );
} finally {
  await sql.end();
}
