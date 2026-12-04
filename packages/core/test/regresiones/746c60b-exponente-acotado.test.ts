/**
 * Regresión de 746c60b: la lectura de montos calculaba `10n ** exp` sin tope. «1e10000000» (10 caracteres) bloqueaba
 * varios segundos el proceso compartido de la API, y cualquier exponente se aceptaba como un monto gigante.
 * Ahora un exponente de más de 30 o más de 40 dígitos es ErrorMonto antes de cualquier potencia.
 *
 * Los exponentes del generador son moderados (hasta 5000) para que el commit anterior termine rápido: el defecto que
 * se prueba es que se aceptan, no cuánto tardan.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parsearDecimal } from '../../src';

const SEMILLA = 74660;

describe('746c60b: magnitud acotada al leer un monto', () => {
  it('B56: un monto con exponente mayor que 30 o con más de 40 dígitos se rechaza con ErrorMonto (RangeError)', () => {
    const exponente = fc.tuple(fc.integer({ min: 1, max: 9 }), fc.integer({ min: 31, max: 5000 }), fc.constantFrom('e', 'E', 'e+'))
      .map(([d, e, s]) => `${d}${s}${e}`);
    const largo = fc.integer({ min: 41, max: 200 }).map((n) => '9'.repeat(n));
    fc.assert(
      fc.property(fc.oneof(exponente, largo), fc.integer({ min: 0, max: 6 }), (texto, escala) => {
        const inicio = performance.now();
        expect(() => parsearDecimal(texto, escala), texto.slice(0, 20)).toThrow(RangeError);
        expect(performance.now() - inicio).toBeLessThan(250);
      }),
      { seed: SEMILLA, numRuns: 500 },
    );
  });

  it('control: hasta el tope (exponente 30, 40 dígitos) se sigue leyendo exacto', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 1, max: 9 }), (e, d) => {
        expect(parsearDecimal(`${d}e${e}`, 2)).toBe(BigInt(d) * 10n ** BigInt(e + 2));
      }),
      { seed: SEMILLA, numRuns: 200 },
    );
  });
});
