/**
 * Regresiones de 39072d8 (entradas aleatorias y controles OWASP): entradas que daban 500, la página de
 * documentos sin tope de bytes y una URL de webhook interna con punto final.
 */
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../../src/app';
import { problemaDeURL } from '../../src/webhooks';
import { caiAleatorio, cerrarPool, cliente, ROL, tenantListo, URL_PG } from '../ayuda';

afterAll(cerrarPool);
const LARGO = 600_000;
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- cuerpos JSON de la API sin tipar en la prueba
const json = async (r: Response) => (await r.json()) as any;
const CONTROL = fc.integer({ min: 0, max: 0x9f }).filter((c) => (c <= 0x08 || c === 0x0b || c === 0x0c || (c >= 0x0e && c <= 0x1f) || c >= 0x7f)).map((c) => String.fromCharCode(c));

describe('39072d8: destinos internos con punto final', () => {
  it('B110: un nombre interno sigue siendo interno con puntos finales y en mayúsculas', () => {
    const interno = fc.oneof(
      fc.constant('localhost'),
      fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/).map((s) => `${s}.localhost`),
      fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/).map((s) => `${s}.internal`),
      fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/).map((s) => `${s}.local`),
    );
    fc.assert(
      fc.property(interno, fc.integer({ min: 0, max: 3 }), fc.boolean(), fc.constantFrom('', ':8443'), (nombre, puntos, mayusculas, puerto) => {
        const host = `${mayusculas ? nombre.toUpperCase() : nombre}${'.'.repeat(puntos)}`;
        expect(problemaDeURL(`https://${host}${puerto}/gancho`, false), host).not.toBeNull();
      }),
      { seed: 110, numRuns: 1000 },
    );
  });
});

describe.skipIf(!URL_PG)('39072d8: entradas que daban 500 y páginas acotadas', () => {
  it('B107: una fecha inexistente, un CAI con NUL o un control en el nombre de la llave o la URL dan 4xx, nunca 500', async () => {
    const { admin } = await tenantListo(SIN_LIMITES);
    const diaInexistente = fc.oneof(
      fc.tuple(fc.integer({ min: 2001, max: 2099 }).filter((a) => a % 4 !== 0), fc.constant(2), fc.integer({ min: 29, max: 31 })),
      fc.tuple(fc.integer({ min: 2001, max: 2099 }), fc.constant(2), fc.integer({ min: 30, max: 31 })),
      fc.tuple(fc.integer({ min: 2001, max: 2099 }), fc.constantFrom(4, 6, 9, 11), fc.constant(31)),
    ).map(([a, m, d]) => `${a}-${String(m).padStart(2, '0')}-${d}`);
    const caso = fc.oneof(
      fc.tuple(fc.constant('fecha' as const), diaInexistente, fc.boolean(), fc.constantFrom('/v1/documentos', '/v1/libro-ventas', '/v1/exportacion')),
      fc.tuple(fc.constant('cai' as const), fc.stringMatching(/^[A-F0-9-]{0,12}$/), fc.stringMatching(/^[A-F0-9-]{0,12}$/), fc.constant('')),
      fc.tuple(fc.constant('llave' as const), fc.string({ maxLength: 10 }), CONTROL, fc.constant('')),
      fc.tuple(fc.constant('webhook' as const), fc.stringMatching(/^[a-z0-9]{0,10}$/), CONTROL, fc.constant('')),
    );
    await fc.assert(
      fc.asyncProperty(caso, async ([tipo, a, b, ruta]) => {
        let r: Response;
        if (tipo === 'fecha') {
          const [desde, hasta] = b ? [a, `${a.slice(0, 4)}-12-31`] : [`${a.slice(0, 4)}-01-01`, a];
          r = await admin('GET', `${ruta}?desde=${desde}&hasta=${hasta}`);
        } else if (tipo === 'cai') {
          r = await admin('GET', `/v1/autorizaciones/${encodeURIComponent(`${a}\u0000${b}`)}/estado`);
        } else if (tipo === 'llave') {
          r = await admin('POST', '/v1/llaves', { nombre: `Caja ${a}${b}`, rol: 'admin' });
        } else {
          r = await admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/${a}${b}`, eventos: ['documento.emitido'] });
        }
        expect(r.status, `${tipo} ${JSON.stringify([a, b])}`).toBeGreaterThanOrEqual(400);
        expect(r.status, `${tipo} ${JSON.stringify([a, b])}`).toBeLessThan(500);
      }),
      { seed: 107, numRuns: 120 },
    );
  }, LARGO);

  it('B109: una página de documentos se corta por bytes; recorrerla con el cursor trae cada documento una vez', async () => {
    const t = await tenantListo(SIN_LIMITES, { rangoFinal: 5000 });
    let siguientePunto = 100;
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 4, max: 8 }), fc.integer({ min: 20, max: 60 }), fc.double({ min: 0.05, max: 2, noNaN: true }), async (n, lineas, fraccion) => {
        // Documentos del mismo tamaño en una serie propia de esta corrida (un punto nuevo).
        const punto = String(siguientePunto++);
        const alta = await t.admin('POST', '/v1/autorizaciones', {
          cai: caiAleatorio(),
          tipoDocumento: '01', establecimiento: '000', puntoEmision: punto, rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: new Date(Date.now() + 300 * 86_400_000).toISOString().slice(0, 10),
        });
        expect(alta.status).toBe(201);
        const docs: string[] = [];
        let tamano = 0;
        let fecha = '';
        for (let i = 0; i < n; i++) {
          const r = await t.admin('POST', '/v1/documentos', {
            establecimiento: '000', puntoEmision: punto,
            documento: { lineas: Array.from({ length: lineas }, (_, j) => ({ descripcion: `${i}-${j}`.padEnd(200, 'x'), cantidad: 1, precioUnitario: '1.00' })) },
          }, { 'idempotency-key': randomUUID() });
          expect(r.status).toBe(201);
          const doc = (await json(r)).documento;
          docs.push(doc.numero);
          tamano = Math.max(tamano, Buffer.byteLength(JSON.stringify(doc)));
          fecha = doc.fechaEmision;
        }
        const maximo = Math.max(1, Math.floor(tamano * fraccion));
        const app = crearApp({ pool: t.pool, modo: 'local', rol: ROL, registrar: () => undefined, ...SIN_LIMITES, maxBytesPagina: maximo } as Parameters<typeof crearApp>[0]);
        const admin = cliente(app, t.llaveAdmin);
        // Una página trae a lo sumo los documentos que empiezan antes del tope: como cada uno pesa al menos `tamano`
        // bytes (la base los guarda con espacios), son a lo sumo ⌊maximo / tamano⌋ + 1.
        const tope = Math.floor(maximo / tamano) + 1;
        const vistos: string[] = [];
        let cursor: string | null = null;
        for (let paginas = 0; paginas < 50; paginas++) {
          const r = await admin('GET', `/v1/documentos?desde=${fecha}&hasta=${fecha}&identificador=000-${punto}-01&limite=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
          expect(r.status).toBe(200);
          const p = await json(r);
          expect(p.documentos.length).toBeGreaterThanOrEqual(1);
          expect(p.documentos.length).toBeLessThanOrEqual(tope);
          vistos.push(...p.documentos.map((d: { numero: string }) => d.numero));
          cursor = p.siguiente;
          if (!p.hayMas) break;
        }
        expect(vistos.sort()).toEqual([...docs].sort());
      }),
      { seed: 109, numRuns: 8 },
    );
  }, LARGO);
});
