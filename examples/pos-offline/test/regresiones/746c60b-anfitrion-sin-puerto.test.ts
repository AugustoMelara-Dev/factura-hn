/**
 * B58 (corregido en 746c60b). Sin la opción `puerto`, el POS apagaba la revisión del anfitrión contra DNS
 * rebinding: un nombre de otro sitio que resolviera a 127.0.0.1 podía anular. Ahora, sin `puerto`, usa el puerto local
 * del socket que atendió, y nunca desactiva la revisión.
 *
 * Barrido con semilla fija (sin fast-check: los ejemplos no lo tienen como dependencia).
 */
import { describe, expect, it } from 'vitest';
import { azar, palabra, posListo, precio, servir, uno } from './ayuda-pos';

const SEMILLA = 5801;

describe('POS: anfitrión sin la opción puerto (746c60b)', () => {
  it('B58: sin puerto configurado, otro Host no pasa y el del propio socket sí', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 30; caso++) {
      const pos = await posListo();
      const s = await servir(pos.manejador);
      try {
        const { documento } = await pos.vender(`venta-${caso}-00001`, { lineas: [{ descripcion: palabra(r), cantidad: '1', precioUnitario: precio(r) }] });
        const ruta = `/api/documentos/${documento.numero}/anular`;
        const ajeno = uno(r, [`${palabra(r)}.example:${s.puerto}`, `${palabra(r)}.example`, `127.0.0.1:${s.puerto + 1}`, `localhost`, `10.0.0.${caso}:${s.puerto}`]);
        const cuerpo = JSON.stringify({ motivo: 'Prueba' });
        const estado = await s.pedir(ruta, { headers: { host: ajeno, 'content-type': 'application/json' }, body: cuerpo });
        expect([ajeno, estado]).toEqual([ajeno, 421]);
        expect((await pos.documento(documento.numero))!.estado).toBe('EMITIDO');
        const propio = uno(r, [`127.0.0.1:${s.puerto}`, `localhost:${s.puerto}`]);
        expect(await s.pedir(ruta, { headers: { host: propio, 'content-type': 'application/json' }, body: cuerpo })).toBe(200);
      } finally {
        await s.cerrar();
      }
    }
  }, 120_000);
});
