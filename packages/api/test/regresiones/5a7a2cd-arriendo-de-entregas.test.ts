/**
 * Defectos corregidos en 5a7a2cd (arrendamiento de las entregas de webhooks).
 *
 * - B171: el arrendamiento se guardaba adelantando `proximo` cinco minutos: reclamar una entrega alteraba el
 *   calendario de reintentos.
 * - B174: una entrega que otra pasada volvía a reclamar (porque el arrendamiento venció) se enviaba igual desde la
 *   cola local de la primera pasada: doble envío.
 */
import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import * as ayuda from '../ayuda';
import { cerrarPool, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';

afterAll(cerrarPool);

const cofre = (ayuda as { cofrePrueba?: CofreSecretos }).cofrePrueba ?? new CofreSecretos(null);

/** Lo que el despacho envía: la URL y la cabecera con el id de la entrega. */
type Envio = { url: string; entrega: string };
const envioDe = (url: string, init?: RequestInit): Envio => ({
  url,
  entrega: new Headers(init?.headers).get('x-facturahn-entrega') ?? '',
});

describe.skipIf(!URL_PG)('5a7a2cd', () => {
  it('B171: reclamar una entrega no cambia su próximo intento', async () => {
    const pool = await poolPrueba();
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 6 * 3600 }), fc.constantFrom(200, 500, 503), async (atrasoSegundos, codigo) => {
        const { admin, tenant } = await tenantListo();
        const destino = `http://127.0.0.1:9/hook-${tenant}`;
        expect((await admin('POST', '/v1/webhooks', { url: destino, eventos: ['documento.emitido'] })).status).toBe(201);
        expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        // El próximo intento quedó en el pasado (p. ej. un reintento agendado que ya llegó).
        const inicial = (await pool.query<{ p: string }>(
          "UPDATE api_entregas SET proximo = now() - make_interval(secs => $2) WHERE tenant = $1 RETURNING proximo::text AS p",
          [tenant, atrasoSegundos],
        )).rows[0]!.p;
        const vistos: string[] = [];
        await despacharWebhooks({
          pool, rol: ROL, cofre, permitirRedInterna: true, soloTenants: [tenant],
          fetch: (async (url: string) => {
            if (url === destino) {
              vistos.push((await pool.query<{ p: string }>('SELECT proximo::text AS p FROM api_entregas WHERE tenant = $1', [tenant])).rows[0]!.p);
            }
            return new Response(null, { status: url === destino ? codigo : 200 });
          }) as unknown as typeof fetch,
        });
        expect(vistos, `atraso de ${atrasoSegundos} s, respuesta ${codigo}`).toEqual([inicial]);
      }),
      { seed: 171_0001, numRuns: 8 },
    );
  }, 300_000);

  it('B174: una entrega reclamada de nuevo por otra pasada no sale también desde la cola de la primera', async () => {
    const pool = await poolPrueba();
    // El arrendamiento vive en `arrendada_hasta` (versiones nuevas) o en `proximo` (anteriores): se vence el que haya.
    const conArriendo = (await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'api_entregas' AND column_name = 'arrendada_hasta'")).rowCount! > 0;
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.constantFrom(200, 500), async (documentos, codigoOtra) => {
        const { admin, tenant } = await tenantListo();
        const destino = `http://127.0.0.1:9/hook-${tenant}`;
        expect((await admin('POST', '/v1/webhooks', { url: destino, eventos: ['documento.emitido'] })).status).toBe(201);
        for (let i = 0; i < documentos; i++) {
          expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        }
        const envios: Envio[] = [];
        const correr = (f: (url: string, init?: RequestInit) => Promise<Response>) =>
          despacharWebhooks({ pool, rol: ROL, cofre, permitirRedInterna: true, soloTenants: [tenant], paralelas: 1, fetch: f as unknown as typeof fetch });
        let primera = true;
        await correr(async (url, init) => {
          if (url !== destino) return new Response(null, { status: 200 });
          const e = envioDe(url, init);
          envios.push(e);
          if (primera) {
            primera = false;
            // Mientras el primer envío tarda, vence el arrendamiento de las demás y otra pasada las atiende.
            await pool.query(
              `UPDATE api_entregas SET ${conArriendo ? 'arrendada_hasta' : 'proximo'} = now() - interval '1 second' WHERE tenant = $1 AND entrega::text <> $2`,
              [tenant, e.entrega],
            );
            await correr(async (u, i2) => {
              if (u === destino) envios.push(envioDe(u, i2));
              return new Response(null, { status: u === destino ? codigoOtra : 200 });
            });
          }
          return new Response(null, { status: 200 });
        });
        const porEntrega = new Map<string, number>();
        for (const e of envios) porEntrega.set(e.entrega, (porEntrega.get(e.entrega) ?? 0) + 1);
        expect(porEntrega.size, `${documentos} entregas`).toBe(documentos);
        expect([...porEntrega.values()], `${documentos} entregas, la otra pasada respondió ${codigoOtra}`).toEqual(Array(documentos).fill(1));
      }),
      { seed: 174_0001, numRuns: 6 },
    );
  }, 300_000);
});
