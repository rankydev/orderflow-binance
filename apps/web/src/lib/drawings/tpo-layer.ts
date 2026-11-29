// Zeichnungen auf dem TPO-Canvas (Etappe 5): gleiche Zeichenroutine wie die Chart-Schicht (paintLayer),
// beschnitten auf die Preisfläche; Preisetiketten der horizontalen Linien (und der Punkte der Auswahl/
// Messung) an der TPO-Preisachse; Legende „Zeitlage angenähert", sobald ein angenähertes Objekt
// (vertikale Linie, Trendlinie/Strahl, Messung) sichtbar ist.
import { approxKind, paintLayer, measureColor, type LayerView, type PaintResult } from './layer.ts';
import type { DrawHost } from './host.ts';
import type { TpoGeom } from './tpo-host.ts';
import type { Drawing } from './model.ts';

export const TPO_APPROX_LEGEND =
  'gestrichelt = Zeitlage angenähert (TPO-Spalten ohne lineare Zeitachse)';

export function paintTpoDrawings(
  ctx: CanvasRenderingContext2D,
  dpr: number,
  host: DrawHost,
  v: LayerView,
  g: TpoGeom,
  axisW: number,
): PaintResult {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, Math.round(g.headerH * dpr), Math.round(g.pw * dpr), Math.round(g.ph * dpr));
  ctx.clip();
  const r = paintLayer(ctx, v, host, dpr, dpr, g.pw, g.headerH + g.ph);
  ctx.restore();
  // Preisetiketten an der Achse (exakt)
  const labels: { u: number; color: string }[] = [];
  const add = (d: Drawing) => {
    const sel = d.id === v.selected || d === v.draft || d === v.measure;
    if (d.kind === 'hline') labels.push({ u: d.pts[0]!.p!, color: d.style.color });
    else if (sel && d.kind !== 'vline')
      for (const p of d.pts)
        if (p.p !== undefined)
          labels.push({ u: p.p, color: d.kind === 'measure' ? measureColor(d) : d.style.color });
  };
  let approx = false;
  if (v.visible) {
    for (const d of v.items) {
      if (v.override && d.id === v.override.id) continue;
      add(d);
      if (approxKind(d)) approx = true;
    }
    if (v.override) add(v.override);
  }
  if (v.measure) add(v.measure);
  if (v.draft) add(v.draft);
  if (v.measure || v.draft?.kind === 'measure') approx = true;
  ctx.font = `${Math.round(11 * dpr)}px ui-monospace, Menlo, monospace`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const top = g.headerH;
  const bot = g.headerH + g.ph;
  for (const l of labels) {
    const y = host.yOfPrice(l.u);
    if (y === null || y < top || y > bot) continue;
    const yy = Math.round((y - 8) * dpr);
    ctx.fillStyle = l.color;
    ctx.fillRect(
      Math.round((g.pw + 1) * dpr),
      yy,
      Math.round((axisW - 2) * dpr),
      Math.round(16 * dpr),
    );
    ctx.fillStyle = '#0f1217';
    ctx.fillText(
      host.fmtPrice?.(l.u) ?? String(l.u),
      Math.round((g.pw + 4) * dpr),
      Math.round(y * dpr),
    );
  }
  if (approx && r.drawn > 0) {
    ctx.font = `${Math.round(11 * dpr)}px system-ui, sans-serif`;
    ctx.textBaseline = 'bottom';
    const text = TPO_APPROX_LEGEND;
    const tw = ctx.measureText(text).width;
    const x = Math.round(8 * dpr);
    const y = Math.round((bot - 4) * dpr);
    ctx.fillStyle = 'rgba(15, 18, 23, 0.85)';
    ctx.fillRect(x - 4 * dpr, y - 15 * dpr, tw + 8 * dpr, 17 * dpr);
    ctx.fillStyle = '#c9d1d9';
    ctx.fillText(text, x, y);
  }
  return r;
}
