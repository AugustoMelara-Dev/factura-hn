/**
 * Defectos corregidos en 9c05751 (revisión final de la 0.3.0).
 *
 * - B121: las respuestas JSON no declaraban `charset=utf-8` (Windows PowerShell 5.1 leía mal los acentos).
 * - B122: sin `Idempotency-Key`, la emisión respondía el código genérico `SOLICITUD_INVALIDA`.
 * - B123: el cupo de reportes simultáneos era solo por tenant: una llave con reportes lentos dejaba sin cupo al admin.
 * - B124: un secreto de webhook que no se descifraba tumbaba la pasada entera, no solo su entrega.
 */
import fc from 'fast-check';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { CofreSecretos, despacharWebhooks } from '../../src/webhooks';
import { cerrarPool, cliente, crearCaja, poolPrueba, ROL, tenantListo, URL_PG, venta } from '../ayuda';

/** Estas pruebas no miden el limitador: sin él, una corrida rápida no termina en 429. */
const SIN_LIMITES = { limiteSolicitudes: { porSegundo: 100_000, rafaga: 100_000 }, limiteTenantSolicitudes: { porSegundo: 100_000, rafaga: 100_000 } };

afterAll(cerrarPool);

const CLAVE = Buffer.alloc(32, 11).toString('base64');

describe.skipIf(!URL_PG)('9c05751', () => {
  it('B121: toda respuesta JSON declara charset=utf-8, también errores, 404, /salud y /openapi.json', async () => {
    const { app, llaveAdmin } = await tenantListo(SIN_LIMITES);
    const conLlave = cliente(app, llaveAdmin);
    const sinLlave = cliente(app, null);
    const solicitudes: Array<() => Promise<Response>> = [
      () => sinLlave('GET', '/salud'),
      () => sinLlave('GET', '/openapi.json'),
      () => sinLlave('GET', '/v1/autorizaciones'),
      () => sinLlave('GET', `/no-existe-${randomUUID()}`),
      () => conLlave('GET', '/v1/autorizaciones'),
      () => conLlave('GET', '/v1/emisores'),
      () => conLlave('GET', `/v1/documentos/000-001-01-${String(randomBytes(3).readUIntBE(0, 3) % 1e8).padStart(8, '0')}`),
      () => conLlave('POST', '/v1/llaves', { nombre: '' }),
      () => conLlave('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() }),
      () => conLlave('POST', '/v1/documentos', venta('-5'), { 'idempotency-key': randomUUID() }),
    ];
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: solicitudes.length - 1 }), async (i) => {
        const r = await solicitudes[i]!();
        await r.arrayBuffer();
        const tipo = r.headers.get('content-type') ?? '';
        if (/^application\/json/i.test(tipo)) expect(tipo.toLowerCase().replace(/\s/g, ''), `solicitud ${i} (${r.status})`).toContain('charset=utf-8');
      }),
      { seed: 121_0001, numRuns: 40 },
    );
  }, 300_000);

  it('B122: una emisión sin Idempotency-Key responde 400 con el código propio IDEMPOTENCY_KEY', async () => {
    const { admin } = await tenantListo(SIN_LIMITES);
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('1.00', '100.00', '9999.99', '-1'), fc.boolean(), async (precio, otraCabecera) => {
        const r = await admin('POST', '/v1/documentos', venta(precio), otraCabecera ? { 'x-otra': 'a' } : {});
        const cuerpo = (await r.json()) as { error?: { codigo?: string } };
        expect([r.status, cuerpo.error?.codigo], `precio ${precio}`).toEqual([400, 'IDEMPOTENCY_KEY']);
      }),
      { seed: 122_0001, numRuns: 20 },
    );
  }, 300_000);

  it('B123: una llave con varios reportes en curso no deja sin cupo a otra llave del mismo tenant', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.constantFrom('libro-ventas', 'exportacion'), async (pedidos, reporte) => {
        const { app, admin, llaveAdmin } = await tenantListo();
        const r0 = await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() });
        const fecha = ((await r0.json()) as { documento: { fechaEmision: string } }).documento.fechaEmision;
        const ruta = `/v1/${reporte}?desde=${fecha}&hasta=${fecha}&formato=csv`;
        const otraLlave = await crearCaja(admin, null, 'admin');
        // La primera llave pide varios reportes y no los lee.
        const lentos = await Promise.all(Array.from({ length: pedidos }, () => cliente(app, llaveAdmin)('GET', ruta)));
        const otra = await cliente(app, otraLlave)('GET', ruta);
        for (const r of [...lentos, otra]) await r.body?.cancel().catch(() => undefined);
        expect(otra.status, `${pedidos} reportes en curso de otra llave`).toBe(200);
      }),
      { seed: 123_0001, numRuns: 6 },
    );
  }, 300_000);

  it('B124: un secreto que no se descifra hace fallar solo su entrega; las demás del lote se entregan', async () => {
    const pool = await poolPrueba();
    const cofre = new CofreSecretos(CLAVE);
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 6 }).filter((m) => m.includes(true) && m.includes(false)), async (malos) => {
        const { admin, tenant } = await tenantListo({ cofre });
        const ids: string[] = [];
        for (let i = 0; i < malos.length; i++) {
          const r = await admin('POST', '/v1/webhooks', { url: `http://127.0.0.1:9/hook-${tenant}-${i}`, eventos: ['documento.emitido'] });
          expect(r.status).toBe(201);
          const cuerpo = (await r.json()) as { id?: string; webhook?: { id: string } };
          ids.push(cuerpo.webhook?.id ?? cuerpo.id!);
        }
        for (const [i, malo] of malos.entries()) {
          if (malo) await pool.query('UPDATE api_webhooks SET secreto = $2 WHERE id = $1', [ids[i], `gcm:${randomBytes(48).toString('base64')}`]);
        }
        expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': randomUUID() })).status).toBe(201);
        await despacharWebhooks({
          pool, rol: ROL, cofre, permitirRedInterna: true, soloTenants: [tenant],
          fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
        }).catch(() => undefined);
        const estados = new Map(
          (await pool.query<{ webhook_id: string; estado: string }>('SELECT webhook_id, estado FROM api_entregas WHERE tenant = $1', [tenant])).rows.map((f) => [f.webhook_id, f.estado]),
        );
        for (const [i, malo] of malos.entries()) {
          if (!malo) expect(estados.get(ids[i]!), `webhook ${i} con secreto legible`).toBe('ENTREGADA');
        }
      }),
      { seed: 124_0001, numRuns: 6 },
    );
  }, 300_000);
});
