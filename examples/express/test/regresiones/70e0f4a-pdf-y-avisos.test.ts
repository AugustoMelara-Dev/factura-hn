/**
 * B34, parte de Express (corregido en 70e0f4a). La tienda servía el PDF de cualquier número
 * (`GET /facturas/<número>.pdf`): los números son consecutivos, así que cualquiera bajaba las facturas de todos. Y un
 * aviso repetido que llegaba mientras el primero se procesaba se procesaba dos veces.
 *
 * Barrido con semilla fija (sin fast-check: los ejemplos no lo tienen como dependencia).
 */
import { describe, expect, it } from 'vitest';
import { azar, entero, fhnFalso, firmar, numeroFactura, palabra, tienda } from './ayuda-tienda';

const SEMILLA = 3470;

describe('tienda Express: PDF por pedido y avisos en curso (70e0f4a)', () => {
  it('B34: el PDF solo sale por el pedido y es su propia factura; un número suelto no descarga nada', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 20; caso++) {
      const { fhn, llamadas } = fhnFalso();
      const propio = numeroFactura(r);
      const id = String(entero(r, 1, 99_999));
      const t = await tienda({
        fhn, modo: 'autorizado', autorizarPedido: () => true,
        buscarPedido: async (x: string) => (x === id ? { id, numeroFactura: propio, articulos: [{ descripcion: palabra(r), cantidad: 1, precioConISV: '10.00' }] } : null),
      });
      try {
        const ajeno = numeroFactura(r);
        await (await fetch(`${t.base}/facturas/${ajeno}.pdf`)).arrayBuffer();
        expect([caso, llamadas]).toEqual([caso, []]);
        const pdf = await fetch(`${t.base}/pedidos/${id}/factura.pdf`);
        await pdf.arrayBuffer();
        expect(pdf.status).toBe(200);
        expect(llamadas).toEqual([`descargar ${propio}`]);
      } finally {
        await t.cerrar();
      }
    }
  }, 60_000);

  it('B34: entregas simultáneas del mismo aviso se procesan una vez', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 20; caso++) {
      const procesados: string[] = [];
      const t = await tienda({
        fhn: fhnFalso().fhn, modo: 'autorizado', autorizarPedido: () => true, buscarPedido: async () => null,
        alRecibirAviso: async (a: { id: string }) => {
          await new Promise((res) => setTimeout(res, entero(r, 5, 20)));
          procesados.push(a.id);
        },
      });
      try {
        const aviso = JSON.stringify({ id: `aviso-${caso}-${entero(r, 1, 1e6)}`, evento: 'documento.emitido', fecha: '2026-11-24T15:00:00Z', datos: {} });
        const veces = entero(r, 2, 5);
        const rs = await Promise.all(Array.from({ length: veces }, () =>
          fetch(`${t.base}/webhooks/factura-hn`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-facturahn-firma': firmar(aviso) }, body: aviso })));
        expect(rs.map((x) => x.status)).toEqual(Array(veces).fill(204));
        expect([caso, procesados.length]).toEqual([caso, 1]);
      } finally {
        await t.cerrar();
      }
    }
  }, 60_000);
});
