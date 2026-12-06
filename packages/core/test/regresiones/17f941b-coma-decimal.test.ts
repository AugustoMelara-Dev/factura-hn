/**
 * Regresión de 17f941b: la lectura de montos quitaba todas las comas, así que «89,50» se leía como 8950 (un monto
 * 100 veces mayor) sin aviso. Ahora la coma solo separa miles en grupos de 3 y cualquier otro uso es ErrorMonto.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parsearDecimal } from '../../src';

const SEMILLA = 17941;
const CORRIDAS = 2000;

describe('17f941b: coma decimal', () => {
  it('B38: una coma usada como separador decimal (1 o 2 cifras después) es un error, no un monto mayor', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.integer({ min: 0, max: 99 }),
        fc.boolean(),
        (entero, fraccion, unaCifra) => {
          const decimales = unaCifra ? String(fraccion % 10) : String(fraccion).padStart(2, '0');
          const texto = `${entero},${decimales}`;
          expect(() => parsearDecimal(texto, 2), texto).toThrow(RangeError);
        },
      ),
      { seed: SEMILLA, numRuns: CORRIDAS },
    );
  });

  it('control: la coma de miles en grupos de 3 se sigue leyendo igual', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 15n }), (centavos) => {
        const entero = (centavos / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        const texto = `${entero}.${(centavos % 100n).toString().padStart(2, '0')}`;
        expect(parsearDecimal(texto, 2)).toBe(centavos);
      }),
      { seed: SEMILLA, numRuns: CORRIDAS },
    );
  });
});
