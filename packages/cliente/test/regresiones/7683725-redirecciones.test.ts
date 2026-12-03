/**
 * B208 (corregido en 7683725). El cliente seguía las redirecciones HTTP con `Authorization: Bearer` (también al
 * descargar PDF, CSV o exportaciones) y no había forma de impedirlo. Ahora `crearCliente({ redirect })` fija el modo
 * en cada solicitud: con `'error'` la llave no viaja a otro destino.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { crearCliente } from '../../src';

const SEMILLA = 7683;
type Cliente = ReturnType<typeof crearCliente>;
const OPERACIONES: Array<[string, (c: Cliente) => Promise<unknown>]> = [
  ['sesion', (c) => c.sesion()],
  ['documento', (c) => c.documento('000-001-01-00000001')],
  ['pdf', (c) => (c as unknown as { documento: (n: string, f: string) => Promise<unknown> }).documento('000-001-01-00000001', 'pdf')],
  ['autorizaciones', (c) => c.autorizaciones()],
  ['libroVentas', (c) => c.libroVentas('2026-11-01', '2026-11-30')],
  ['libroVentasCSV', (c) => c.libroVentasCSV('2026-11-01', '2026-11-30')],
  ['exportacion', (c) => c.exportacion('2026-11-01', '2026-11-30', 'csv')],
];

describe('redirecciones del cliente (7683725)', () => {
  it('B208: con redirect fijado, ninguna solicitud del cliente (API ni descargas) sigue redirecciones', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<RequestRedirect>('error', 'manual'),
        fc.subarray(OPERACIONES, { minLength: 1 }),
        fc.stringMatching(/^fhn_test_[A-Za-z0-9]{8,32}$/),
        async (redirect, operaciones, llave) => {
          const vistas: Array<{ redirect: RequestRedirect; autorizacion: string | null }> = [];
          const falso = (async (entrada: RequestInfo | URL, init?: RequestInit) => {
            const r = entrada instanceof Request ? entrada : new Request(entrada, init);
            vistas.push({ redirect: r.redirect, autorizacion: r.headers.get('authorization') });
            return Response.json({ error: { codigo: 'PRUEBA', mensaje: 'Respuesta de prueba.' } }, { status: 500 });
          }) as typeof fetch;
          const cliente = crearCliente({ url: 'https://api.ejemplo.example', llave, fetch: falso, redirect } as Parameters<typeof crearCliente>[0]);
          for (const [, operar] of operaciones) await operar(cliente).catch(() => undefined);
          expect(vistas.length).toBeGreaterThanOrEqual(operaciones.length);
          for (const v of vistas) expect(v).toEqual({ redirect, autorizacion: `Bearer ${llave}` });
        },
      ),
      { seed: SEMILLA, numRuns: 100 },
    );
  });
});
