/**
 * Defectos corregidos en 3625e3d (revisión previa a la 0.2.0).
 *
 * - B46: el tiempo máximo de una entrega HTTP era de inactividad del socket: un receptor que responde byte a byte
 *   alargaba la entrega sin fin.
 * - B47: el servidor despachaba en una sola pasada serial con una bandera `ocupado`: mientras el receptor lento de
 *   un tenant tenía la pasada abierta, los avisos nuevos de los demás tenants esperaban.
 * - B48: `MAX_INTENTOS = 8`: los reintentos se agotaban en unos 64 minutos y un receptor caído una noche perdía el
 *   aviso.
 * - B49: si la API arrancaba antes que Postgres, la primera consulta fallaba y el proceso terminaba (y quedaba
 *   reiniciándose en bucle).
 */
import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../../src/app';
import { crearTenant } from '../../src/operador';
import { arrancar } from '../../src/servidor';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import * as ayuda from '../ayuda';
import { caiAleatorio, cerrarPool, cliente, EMISOR, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';
import { baseTemporal, esperarQue, fechaDentroDe, postgresQueArrancaTarde, puertoLibre } from './apoyo-api';

afterAll(cerrarPool);

const cofre = (ayuda as { cofrePrueba?: CofreSecretos }).cofrePrueba ?? new CofreSecretos(null);
const MINUTO = 60_000;

/** Un tenant con un webhook hacia `url` y un documento emitido (una entrega pendiente). */
async function entregaPendiente(url: string) {
  const { admin, tenant } = await tenantListo();
  expect((await admin('POST', '/v1/webhooks', { url, eventos: ['documento.emitido'] })).status).toBe(201);
  expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
  return tenant;
}

describe.skipIf(!URL_PG)('3625e3d', () => {
  it('B46: una entrega termina en su tiempo máximo aunque el receptor mande la respuesta byte a byte', async () => {
    const pool = await poolPrueba();
    const sockets = new Set<net.Socket>();
    // Receptor que, después de leer la solicitud, manda cabeceras de a un carácter cada `goteo` ms (hasta 10 s).
    let goteo = 50;
    const srv = net.createServer((s) => {
      sockets.add(s);
      s.on('error', () => undefined);
      s.once('data', () => {
        const texto = `HTTP/1.1 200 OK\r\nX-Lento: ${'a'.repeat(5000)}`;
        let i = 0;
        const t = setInterval(() => {
          if (s.destroyed || i >= texto.length) return clearInterval(t);
          s.write(texto[i++]!);
        }, goteo);
        setTimeout(() => {
          clearInterval(t);
          s.destroy();
        }, 10_000);
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const puerto = (srv.address() as net.AddressInfo).port;
    try {
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 300, max: 1000 }), fc.integer({ min: 10, max: 100 }), async (tiempoMaximo, cada) => {
          goteo = cada;
          const tenant = await entregaPendiente(`http://127.0.0.1:${puerto}/hook-${randomUUID()}`);
          const inicio = Date.now();
          await despacharWebhooks({ pool, rol: ROL, cofre, permitirRedInterna: true, tiempoMaximo, soloTenants: [tenant] });
          const duracion = Date.now() - inicio;
          const e = await pool.query('SELECT estado, ultimo_error FROM api_entregas WHERE tenant = $1', [tenant]);
          expect(e.rows[0].ultimo_error).toBe('Tiempo agotado');
          expect(duracion, `tiempo máximo ${tiempoMaximo} ms, un byte cada ${cada} ms`).toBeLessThan(tiempoMaximo + 4000);
        }),
        { seed: 46_0001, numRuns: 4 },
      );
    } finally {
      for (const s of sockets) s.destroy();
      srv.close();
    }
  }, 600_000);

  it('B48: un receptor caído hasta 14 horas recibe el aviso cuando vuelve (los reintentos no se agotan antes)', async () => {
    const pool = await poolPrueba();
    const destino = `http://127.0.0.1:9/hook-${randomUUID()}`;
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 70, max: 14 * 60 }), async (minutosCaido) => {
        const tenant = await entregaPendiente(destino);
        const inicio = Date.now();
        let reloj = inicio;
        const fetchFalso = (async (url: string) =>
          new Response(null, { status: url === destino && reloj - inicio < minutosCaido * MINUTO ? 503 : 200 })) as unknown as typeof fetch;
        let estado = 'PENDIENTE';
        for (let pasada = 0; pasada < 60 && estado === 'PENDIENTE'; pasada++) {
          await despacharWebhooks({ pool, rol: ROL, cofre, permitirRedInterna: true, fetch: fetchFalso, ahora: () => new Date(reloj), soloTenants: [tenant] });
          const f = (await pool.query<{ estado: string; proximo: Date }>('SELECT estado, proximo FROM api_entregas WHERE tenant = $1', [tenant])).rows[0]!;
          estado = f.estado;
          // El tiempo simulado salta al próximo intento programado; en la base, el intento queda vencido ya.
          reloj = f.proximo.getTime();
          await pool.query("UPDATE api_entregas SET proximo = now() - interval '1 second' WHERE tenant = $1", [tenant]);
        }
        expect(estado, `receptor caído ${minutosCaido} min`).toBe('ENTREGADA');
      }),
      { seed: 48_0001, numRuns: 5 },
    );
  }, 600_000);

  it('B49: si Postgres acepta conexiones un rato después de arrancar la API, el arranque espera y termina bien', async () => {
    const base = await baseTemporal();
    try {
      await fc.assert(
        fc.asyncProperty(fc.integer({ min: 300, max: 2500 }), async (retraso) => {
          const proxy = await postgresQueArrancaTarde(base.url, retraso);
          const puerto = await puertoLibre();
          try {
            const s = await arrancar({ DATABASE_URL: proxy.url, FHN_MODO: 'local', PUERTO: String(puerto), FHN_HOST: '127.0.0.1' }).catch(
              (e: Error) => e,
            );
            expect(s instanceof Error ? `arrancar falló: ${s.message}` : 'arrancó').toBe('arrancó');
            if (!(s instanceof Error)) {
              expect((await fetch(`http://127.0.0.1:${puerto}/salud`)).status).toBe(200);
              await s.cerrar();
            }
          } finally {
            await proxy.cerrar();
          }
        }),
        { seed: 49_0001, numRuns: 3 },
      );
    } finally {
      await base.borrar();
    }
  }, 300_000);

  // Ejemplo y no propiedad: depende del intervalo fijo de 5 s del servidor real; no hay entrada que generar.
  it('B47: con el receptor de un tenant colgado, los avisos nuevos de otro tenant salen en la pasada siguiente', async () => {
    const base = await baseTemporal();
    const puerto = await puertoLibre();
    const servidor = await arrancar({ DATABASE_URL: base.url, FHN_MODO: 'local', PUERTO: String(puerto), FHN_HOST: '127.0.0.1' });
    const pool = new pg.Pool({ connectionString: base.url, max: 5 });
    const colgadas: http.ServerResponse[] = [];
    let recibioA = false;
    const llegadasB: { numero: string; ms: number }[] = [];
    const receptorA = http.createServer((req, res) => {
      req.resume();
      recibioA = true;
      colgadas.push(res); // nunca responde: la entrega dura el tiempo máximo del servidor (10 s)
    });
    const receptorB = http.createServer((req, res) => {
      let cuerpo = '';
      req.on('data', (d) => (cuerpo += d));
      req.on('end', () => {
        llegadasB.push({ numero: JSON.parse(cuerpo).datos.numero, ms: Date.now() });
        res.end('ok');
      });
    });
    await new Promise<void>((r) => receptorA.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => receptorB.listen(0, '127.0.0.1', r));
    try {
      const preparar = async (nombre: string, url: string) => {
        const tenant = `${nombre}-${randomUUID().slice(0, 8)}`;
        const { llaveAdmin } = await crearTenant(pool, { tenant, nombre: tenant, limiteMensual: null });
        const admin = cliente(crearApp({ pool, modo: 'local', rol: ROL, registrar: () => undefined }), llaveAdmin);
        expect((await admin('POST', '/v1/emisores', EMISOR)).status).toBe(201);
        const aut = await admin('POST', '/v1/autorizaciones', {
          cai: caiAleatorio(), tipoDocumento: '01', establecimiento: '000', puntoEmision: '001', rangoInicial: 1, rangoFinal: 100,
          fechaLimiteEmision: fechaDentroDe(300),
        });
        expect(aut.status).toBe(201);
        expect((await admin('POST', '/v1/webhooks', { url, eventos: ['documento.emitido'] })).status).toBe(201);
        return admin;
      };
      const a = await preparar('a', `http://127.0.0.1:${(receptorA.address() as net.AddressInfo).port}/hook`);
      const b = await preparar('b', `http://127.0.0.1:${(receptorB.address() as net.AddressInfo).port}/hook`);
      expect((await a('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
      expect((await b('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
      // Una pasada del servidor toma las dos entregas: la de A se queda colgada.
      expect(await esperarQue(() => recibioA && llegadasB.length === 1, 20_000)).toBe(true);
      const r = await b('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() });
      expect(r.status).toBe(201);
      const emitido = Date.now();
      const numero = ((await r.json()) as { documento: { numero: string } }).documento.numero;
      await esperarQue(() => llegadasB.some((l) => l.numero === numero), 25_000);
      const llegada = llegadasB.find((l) => l.numero === numero);
      expect(llegada ? llegada.ms - emitido : Infinity, 'ms hasta que llega el segundo aviso de B').toBeLessThan(11_000);
    } finally {
      for (const res of colgadas) res.destroy();
      receptorA.close();
      receptorB.close();
      await servidor.cerrar().catch(() => undefined);
      await pool.end();
      await base.borrar();
    }
  }, 300_000);
});
