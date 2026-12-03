/**
 * B234 (corregido en 3c05d87). La cola de sincronización guardaba solo el número y, al enviar, leía el estado actual
 * del documento: el aviso `documento.emitido` de una factura que se anuló antes de sincronizar salía como ANULADO.
 * Ahora cada aviso lleva el documento como estaba en ese evento.
 *
 * Barrido con semilla fija (sin fast-check: los ejemplos no lo tienen como dependencia).
 */
import { describe, expect, it } from 'vitest';
import { azar, entero, palabra, posListo, precio } from './ayuda-pos';

const SEMILLA = 23_405;

describe('POS: cola de sincronización (3c05d87)', () => {
  it('B234: cada aviso lleva el estado del documento en su evento, aunque se haya anulado antes de enviar', async () => {
    const r = azar(SEMILLA);
    for (let caso = 0; caso < 25; caso++) {
      const pos = await posListo();
      const n = entero(r, 1, 6);
      const numeros: string[] = [];
      for (let i = 0; i < n; i++) {
        numeros.push((await pos.vender(`venta-${caso}-${i}-0000`, { lineas: [{ descripcion: palabra(r), cantidad: '1', precioUnitario: precio(r) }] })).documento.numero);
      }
      const anulados = numeros.filter(() => r() < 0.5);
      for (const numero of anulados) await pos.anular(numero, 'Error de digitación');
      const avisos: Array<{ evento: string; numero: string; estado: string }> = [];
      await pos.sincronizar(async (a: { evento: string; documento: { numero: string; estado: string } }) => {
        avisos.push({ evento: a.evento, numero: a.documento.numero, estado: a.documento.estado });
      });
      const esperado = [
        ...numeros.map((numero) => ({ evento: 'documento.emitido', numero, estado: 'EMITIDO' })),
        ...anulados.map((numero) => ({ evento: 'documento.anulado', numero, estado: 'ANULADO' })),
      ];
      expect([caso, avisos]).toEqual([caso, esperado]);
    }
  }, 120_000);
});
