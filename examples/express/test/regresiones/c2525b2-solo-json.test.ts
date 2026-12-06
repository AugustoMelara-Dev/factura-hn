/**
 * B76 (corregido en c2525b2). `POST /pedidos/:id/factura` aceptaba `text/plain` o un formulario: otro sitio podía
 * hacer facturar un pedido desde el navegador sin la verificación previa (preflight) de CORS.
 *
 * Barrido con semilla fija (sin fast-check: los ejemplos no lo tienen como dependencia).
 */
import { describe, expect, it } from 'vitest';
import { azar, entero, fhnFalso, palabra, tienda, uno } from './ayuda-tienda';

const SEMILLA = 7607;

describe('tienda Express: solo JSON en la emisión (c2525b2)', () => {
  it('B76: sin content-type application/json, 415 y no se busca ni se emite nada', async () => {
    const r = azar(SEMILLA);
    const { fhn, llamadas } = fhnFalso();
    const t = await tienda({
      fhn, modo: 'autorizado', autorizarPedido: () => true,
      buscarPedido: async (id: string) => {
        llamadas.push(`buscar ${id}`);
        return { id, articulos: [{ descripcion: 'Cemento', cantidad: 1, precioConISV: '245.00' }] };
      },
    });
    try {
      for (let caso = 0; caso < 40; caso++) {
        const tipo = uno(r, [
          'text/plain', 'text/plain; charset=utf-8', 'application/x-www-form-urlencoded', `multipart/form-data; boundary=${palabra(r)}`,
          'application/jsonx', 'text/json', null,
        ]);
        const cuerpo = uno(r, ['{}', `a=${palabra(r)}`, JSON.stringify({ pedido: entero(r, 1, 999) })]);
        const resp = await fetch(`${t.base}/pedidos/${entero(r, 1, 999)}/factura`, { method: 'POST', headers: tipo ? { 'content-type': tipo } : {}, body: cuerpo });
        await resp.text();
        expect([tipo, resp.status]).toEqual([tipo, 415]);
      }
      expect(llamadas).toEqual([]);
    } finally {
      await t.cerrar();
    }
  }, 60_000);
});
