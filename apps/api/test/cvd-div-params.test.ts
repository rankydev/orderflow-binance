// /api/v1/cvd-div: Eingabeprüfung ohne Datenbank – ungültige Eingaben ergeben 400 (nie 500), bevor ein Symbol oder
// die Datenbank gebraucht wird. (Die übrigen Fälle prüft cvd-div.int.test.ts gegen eine Wegwerf-DB.)
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { Deps } from '../src/context.ts';
import { HttpError } from '../src/errors.ts';
import { registerCvdDivRoutes } from '../src/routes/cvd-div.ts';

const DAY = 86_400_000;

function app() {
  const a = Fastify({ logger: false });
  a.decorateRequest('ctx', null as never);
  a.setErrorHandler(async (err, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    return reply.code(500).send({ error: String(err) });
  });
  // keine Abhängigkeiten: jede gültige Anfrage scheiterte erst danach (500) – hier nur ungültige
  registerCvdDivRoutes(a, {} as Deps);
  return a;
}

describe('GET /api/v1/cvd-div – ungültige Eingaben → 400', () => {
  const a = app();
  const q = (s: string) => a.inject({ method: 'GET', url: `/api/v1/cvd-div?${s}` });
  it.each([
    [`sym=BTCUSDT&from=0&to=${DAY}`, 'from = 0 (Vorlauf vor 1970)'],
    [`sym=BTCUSDT&from=-${DAY}&to=${DAY}`, 'negativ'],
    [`sym=BTCUSDT&from=x&to=${DAY}`, 'kein Wert'],
    [`sym=BTCUSDT&from=${DAY}&to=${DAY}`, 'leerer Bereich'],
    [`sym=BTCUSDT&from=${DAY + 1}&to=${2 * DAY}`, 'nicht auf Tagesgrenze'],
    [`sym=BTCUSDT&from=${DAY}&to=${2 ** 53}`, 'zu groß'],
    [`sym=BTCUSDT&from=${DAY}&to=${33 * DAY}`, 'mehr als 31 Tage'],
    [`sym=BTCUSDT&from=${DAY}&to=${2 * DAY}&q=4`, 'q nicht in den Stufen'],
    [`sym=BTCUSDT&from=${DAY}&to=${2 * DAY}&q=5&q=8`, 'q doppelt'],
    [`sym=BTCUSDT&from=${DAY}&to=${2 * DAY}&ext=2`, 'ext ungültig'],
    [`sym=BTCUSDT&from=${DAY}&to=${2 * DAY}&tf=1m`, 'unbekannter Parameter'],
    [`sym=bad sym&from=${DAY}&to=${2 * DAY}`, 'Symbol'],
    [`from=${DAY}&to=${2 * DAY}`, 'Symbol fehlt'],
  ])('%s (%s)', async (s) => {
    const r = await q(s);
    expect(r.statusCode).toBe(400);
  });
});
