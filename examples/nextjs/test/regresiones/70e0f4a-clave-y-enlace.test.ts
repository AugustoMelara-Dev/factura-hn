/**
 * Defectos del ejemplo de Next.js corregidos en 70e0f4a.
 *
 * B33: tras un error fiscal (422) el formulario volvía a la clave de idempotencia de la venta anterior, y el
 * reintento podía devolver la factura de esa venta: el estado de error no llevaba la clave que se debía conservar.
 * B34, parte de Next.js: el PDF se servía por número sin enlace firmado: cualquiera recorría los números y bajaba
 * las facturas de todos.
 *
 * Barrido con semilla fija (sin fast-check: los ejemplos no lo tienen como dependencia).
 */
import { ErrorFacturaHN } from '@factura-hn/cliente';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as descargarPDF } from '../../app/facturas/[numero]/route';
import { facturarVenta } from '../../lib/ventas';
import { azar, entero, entornoDePrueba, numeroFactura, palabra, uno } from './ayuda-next';

const SEMILLA = 3370;
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Next.js: clave tras un error y PDF con enlace firmado (70e0f4a)', () => {
  it('B33: tras cada envío, la clave del siguiente es la misma si hubo error fiscal y una nueva si se emitió', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 30; caso++) {
      let siguiente = 0;
      const nuevaClave = () => `clave-${caso}-${++siguiente}-${entero(r, 1000, 9999)}`;
      const facturas = new Map<string, string>();
      const fhn = {
        async emitir(_c: unknown, { idempotencyKey }: { idempotencyKey: string }) {
          const previa = facturas.get(idempotencyKey);
          if (previa) return { documento: { numero: previa, totales: { total: 10 } }, repetida: true };
          if (r() < 0.5) throw new ErrorFacturaHN(422, 'LINEA_PRECIO', 'El precio no es válido.', [{ codigo: 'LINEA_PRECIO', mensaje: 'El precio no es válido.' }], []);
          const numero = numeroFactura(r);
          facturas.set(idempotencyKey, numero);
          return { documento: { numero, totales: { total: 10 } }, repetida: false };
        },
      };
      vi.stubEnv('FHN_SECRETO_ENLACES', 'secreto-de-enlaces-de-prueba-0123456789abcdef');
      let clave = nuevaClave();
      for (let envio = 0; envio < entero(r, 2, 6); envio++) {
        const datos = new FormData();
        for (const [k, v] of Object.entries({ clave, descripcion: palabra(r), cantidad: '1', precio: '10.00' })) datos.set(k, v);
        const estado = (await facturarVenta(fhn as never, datos, nuevaClave)) as { tipo: string; clave?: string; siguienteClave?: string; repetida?: boolean };
        // Ninguna venta devuelve la factura de otra.
        expect([caso, envio, estado.repetida ?? false]).toEqual([caso, envio, false]);
        const proxima = estado.clave ?? estado.siguienteClave;
        expect([caso, envio, typeof proxima]).toEqual([caso, envio, 'string']);
        if (estado.tipo === 'error') expect(proxima).toBe(clave);
        else expect(facturas.has(proxima!)).toBe(false);
        clave = proxima!;
      }
    }
  });

  it('B34: sin una firma válida, la ruta del PDF responde 404 sin pedir nada a la API', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 30; caso++) {
      const { llamadas } = entornoDePrueba();
      const numero = numeroFactura(r);
      const consulta = uno(r, ['', `?firma=${palabra(r)}`, `?firma=${'A'.repeat(43)}&exp=${Date.now() + 60_000}`, `?exp=${Date.now() + 60_000}`]);
      const resp = await descargarPDF(new Request(`http://127.0.0.1:3002/facturas/${numero}${consulta}`), { params: Promise.resolve({ numero }) })
        .catch((e: unknown) => new Response(String(e), { status: 599 }));
      expect([consulta, resp.status, llamadas]).toEqual([consulta, 404, []]);
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});
