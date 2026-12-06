/**
 * Regresión de ed01d1b: `crearDocumento` con `AlmacenCorrelativos`/`AlmacenMemoria` llevaba el correlativo por CAI y
 * guardaba el documento fuera de la transacción del número: un número podía consumirse sin documento. La corrección
 * eliminó ese camino; queda solo `emitir` sobre `AlmacenFiscal`, que reserva y guarda en la misma transacción.
 *
 * Ejemplo (estructural): el defecto era la existencia del camino no atómico en la API pública. No hay entrada que
 * variar: la propiedad «todo número consumido tiene su documento» ya la cumplía `emitir` en el commit anterior.
 */
import { describe, expect, it } from 'vitest';
import * as sdk from '../../src';

describe('ed01d1b: un solo camino para emitir', () => {
  it('B06: la API pública ya no ofrece crearDocumento ni los almacenes de correlativos sin documento', () => {
    const publico = Object.keys(sdk);
    for (const nombre of ['crearDocumento', 'AlmacenMemoria', 'AlmacenCorrelativos', 'RangoAgotadoError']) {
      expect(publico, nombre).not.toContain(nombre);
    }
  });
});
