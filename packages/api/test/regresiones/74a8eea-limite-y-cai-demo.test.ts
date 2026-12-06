/**
 * Regresiones de 74a8eea: la cubeta de una llave se gastaba por su prefijo (público) antes de comprobar el secreto,
 * y un CAI ficticio (DEMO00) se registraba sin decirlo en un punto real; el tenant demo aceptaba CAI reales.
 */
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../../src/app';
import { crearLlaveOperador, iniciarLocal } from '../../src/operador';
import { caiAleatorio, cerrarPool, cliente, crearCaja, poolPrueba, ROL, tenantListo, URL_PG } from '../ayuda';

/** Estas pruebas no miden el limitador: sin él, una corrida rápida no termina en 429. */
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };

afterAll(cerrarPool);
const LARGO = 600_000;
const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('');
const FECHA_LIMITE = new Date(Date.now() + 300 * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!URL_PG)('74a8eea: límite por llave y CAI ficticios', () => {
  it('B77: quien conoce el prefijo de una llave no la deja en 429 con secretos falsos', async () => {
    const t = await tenantListo();
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 5 }),
        fc.integer({ min: 0, max: 30 }),
        fc.boolean(),
        fc.array(fc.constantFrom(...BASE64URL), { minLength: 43, maxLength: 43 }),
        async (rafaga, extra, usadaAntes, secreto) => {
          const app = crearApp({ pool: t.pool, modo: 'local', rol: ROL, registrar: () => undefined, limiteSolicitudes: { porSegundo: 0.001, rafaga } });
          const caja = await crearCaja(cliente(app, t.llaveAdmin), '001');
          const prefijo = /^(.*?_[0-9a-f]{12}_)/.exec(caja)![1]!;
          const falsa = `${prefijo}${secreto.join('')}`;
          fc.pre(falsa !== caja);
          if (usadaAntes) expect((await cliente(app, caja)('GET', '/v1/autorizaciones')).status).toBe(200);
          for (let i = 0; i < rafaga + extra; i++) expect([401, 429]).toContain((await cliente(app, falsa)('GET', '/v1/autorizaciones')).status);
          expect((await cliente(app, caja)('GET', '/v1/autorizaciones')).status).toBe(200);
        },
      ),
      { seed: 77, numRuns: 15 },
    );
  }, LARGO);

  it('B85: un CAI ficticio no se registra sin «prueba: true» en un tenant real, y el tenant demo no acepta CAI reales', async () => {
    const { admin } = await tenantListo(SIN_LIMITES);
    const pool = await poolPrueba();
    await iniciarLocal(pool, { demo: true, rol: ROL });
    const app = crearApp({ pool, modo: 'local', rol: ROL, registrar: () => undefined });
    const demo = cliente(app, await crearLlaveOperador(pool, { tenant: 'demo', rol: 'admin', nombre: 'Prueba de regresión' }));
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 9999 }),
        fc.constantFrom('01', '06'),
        fc.integer({ min: 2, max: 999 }),
        fc.constantFrom(undefined, false),
        async (serie, tipoDocumento, punto, prueba) => {
          const aut = {
            tipoDocumento, establecimiento: '000', puntoEmision: String(punto).padStart(3, '0'), rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: FECHA_LIMITE,
          };
          const ficticio = `DEMO00-NO-VALIDO-0000-0000-${String(serie).padStart(4, '0')}-${tipoDocumento}`;
          const r = await admin('POST', '/v1/autorizaciones', { ...aut, cai: ficticio, ...(prueba === undefined ? {} : { prueba }) });
          expect(r.status).toBe(422);
          const real = await demo('POST', '/v1/autorizaciones', { ...aut, cai: caiAleatorio() });
          expect(real.status).toBe(422);
        },
      ),
      { seed: 85, numRuns: 25 },
    );
  }, LARGO);
});
