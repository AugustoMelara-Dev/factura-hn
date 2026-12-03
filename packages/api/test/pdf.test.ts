/**
 * PDF de la API: aislamiento de caché en memoria y pruebas de integración con PostgreSQL real.
 */
import { randomUUID } from 'node:crypto';
import type { DocumentoFiscal } from 'factura-hn';
import { renderizarPDF } from '@factura-hn/pdf';
import { crearFacturadorDemo, EMISOR_DEMO } from 'factura-hn/demo';
import type pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { crearApp } from '../src/app';
import { generarLlave } from '../src/llaves';
import { cerrarPool, cliente, cofrePrueba, ROL, tenantListo, URL_PG, venta } from './ayuda';

const conBase = describe.skipIf(!URL_PG);
afterAll(cerrarPool);

const json = async (r: Response) => (await r.json()) as Record<string, any>;
const emitir = (c: ReturnType<typeof cliente>, cuerpo: unknown, clave = randomUUID()) => c('POST', '/v1/documentos', cuerpo, { 'idempotency-key': clave });

it('la misma app sirve los bytes propios de cada tenant para un mismo número de documento', async () => {
  const crearCaso = async (letra: string) => {
    const tenant = `tenant-ficticio-${letra.toLowerCase()}`;
    const razonSocial = `Comercio ficticio ${letra}`;
    const caja = await crearFacturadorDemo({
      emisor: { ...EMISOR_DEMO, razonSocial },
      tipos: ['01'],
      reloj: () => new Date('2026-01-15T15:00:00Z'),
    });
    const documento = await caja.emitir({ lineas: [{ descripcion: 'Martillo de prueba', cantidad: 1, precioUnitario: '10.00' }] });
    return { tenant, razonSocial, documento, ...generarLlave('prueba') };
  };
  const [a, b] = await Promise.all([crearCaso('A'), crearCaso('B')]);
  expect(a.documento.numero).toBe(b.documento.numero);
  const casos = [a, b];

  // Doble de persistencia local: la app ejecuta la autenticación, la consulta del documento y la caché reales.
  const pool = {
    connect: async () => ({
      query: async (sql: string, parametros: unknown[] = []) => {
        // Apertura de la transacción en un solo viaje: BEGIN; SET LOCAL ROLE …; set_config del tenant.
        if (/^BEGIN(?: ISOLATION LEVEL REPEATABLE READ READ ONLY)?; SET LOCAL ROLE \w+; SELECT set_config\('factura_hn\.tenant', '[^']*', true\)$/.test(sql)) {
          return { rows: [] };
        }
        switch (sql) {
          case 'SELECT * FROM fhn_api_autenticar($1)': {
            const caso = casos.find(({ prefijo }) => prefijo === parametros[0]);
            return {
              rows: caso ? [{
                tenant: caso.tenant, hash: caso.hash, rol: 'caja', establecimiento: '000', punto_emision: '001',
                limite_mensual: null, id: caso.prefijo, nombre: 'Caja de prueba', modo: 'prueba',
              }] : [],
            };
          }
          case 'SELECT datos FROM fhn_documentos WHERE tenant = $1 AND numero = $2': {
            const caso = casos.find(({ tenant, documento }) => tenant === parametros[0] && documento.numero === parametros[1]);
            return { rows: caso ? [{ datos: caso.documento }] : [] };
          }
          case 'BEGIN':
          case `SET LOCAL ROLE ${ROL}`:
          case "SELECT set_config('factura_hn.tenant', $1, true)":
          case 'SELECT fhn_api_marcar_uso($1, $2)':
          case 'COMMIT':
          case 'ROLLBACK':
            return { rows: [] };
          default:
            throw new Error(`Consulta inesperada del doble de persistencia: ${sql}`);
        }
      },
      release: () => undefined,
    }),
  } as unknown as pg.Pool;
  const codificador = new TextEncoder();
  const renderPDF = vi.fn(async (doc: DocumentoFiscal) => codificador.encode(doc.emisor.razonSocial));
  const app = crearApp({ pool, modo: 'alojado', rol: ROL, cofre: cofrePrueba, renderPDF });
  const ruta = `/v1/documentos/${a.documento.numero}.pdf`;

  for (const caso of [a, b, a, b]) {
    const respuesta = await cliente(app, caso.llave)('GET', ruta);
    expect(respuesta.status).toBe(200);
    expect(respuesta.headers.get('content-type')).toBe('application/pdf');
    expect(new Uint8Array(await respuesta.arrayBuffer())).toEqual(codificador.encode(caso.razonSocial));
  }
  expect(renderPDF).toHaveBeenCalledTimes(2);
});

conBase('PDF: caché y concurrencia', () => {
  it('dos tenants descargan su PDF real con el mismo número fiscal, en frío y desde la caché', async () => {
    const a = await tenantListo({ modo: 'alojado' });
    const b = await tenantListo({ modo: 'alojado' });
    const segundo = cliente(a.app, b.llaveAdmin); // Una sola instancia de la API y una sola caché.
    const facturar = async (admin: ReturnType<typeof cliente>, nombre: string) => {
      const pedido = venta();
      const r = await emitir(admin, {
        ...pedido, documento: { ...pedido.documento, cliente: { nombre, rtn: '99990000000002' } },
      });
      expect(r.status).toBe(201);
      return (await r.json() as { documento: DocumentoFiscal }).documento;
    };
    const docA = await facturar(a.admin, 'Cliente ficticio A');
    const ruta = `/v1/documentos/${docA.numero}.pdf`;
    const descargar = async (admin: ReturnType<typeof cliente>) => {
      const r = await admin('GET', ruta);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('application/pdf');
      return Buffer.from(await r.arrayBuffer());
    };
    const esperadoA = Buffer.from(await renderizarPDF(docA));
    expect((await descargar(a.admin)).equals(esperadoA)).toBe(true);
    expect((await segundo('GET', ruta)).status).toBe(404);
    const docB = await facturar(segundo, 'Cliente ficticio B');
    expect(docB.numero).toBe(docA.numero);
    const esperadoB = Buffer.from(await renderizarPDF(docB));
    expect(esperadoB.equals(esperadoA)).toBe(false);
    for (const admin of [segundo, a.admin, segundo]) {
      expect((await descargar(admin)).equals(admin === segundo ? esperadoB : esperadoA)).toBe(true);
    }
  });

  it('con la concurrencia llena responde 503 PDF_SATURADO y Retry-After, sin perder los PDF en curso', async () => {
    const pendientes: Array<() => void> = [];
    const t = await tenantListo({
      renderPDF: () => new Promise<Uint8Array>((resolver) => {
        pendientes.push(() => resolver(new Uint8Array([1, 2, 3])));
      }),
    });
    const numeros: string[] = [];
    for (let i = 0; i < 3; i++) numeros.push((await json(await emitir(t.admin, venta(`1.0${i}`)))).documento.numero as string);

    const uno = t.admin('GET', `/v1/documentos/${numeros[0]}.pdf`);
    const dos = t.admin('GET', `/v1/documentos/${numeros[1]}.pdf`);
    await vi.waitFor(() => expect(pendientes).toHaveLength(2));
    const tercero = await t.admin('GET', `/v1/documentos/${numeros[2]}.pdf`);
    expect(tercero.status).toBe(503);
    expect((await json(tercero)).error.codigo).toBe('PDF_SATURADO');
    expect(Number(tercero.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    pendientes.forEach((resolver) => resolver());
    const [r1, r2] = await Promise.all([uno, dos]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
  });
});
