/**
 * Regresión de ef5635a: el dinero se calculaba en `number`. El precio unitario se redondeaba a centavos antes de
 * multiplicar por la cantidad (un precio de 4 decimales perdía su fracción en silencio) y un `number` con ruido
 * binario, como 0.1 + 0.2, se aceptaba y se redondeaba sin aviso.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { calcularDocumento } from '../../src';

const SEMILLA = 5635;
const CORRIDAS = 1000;

describe('ef5635a: dinero exacto, sin punto flotante', () => {
  it('B03: el importe de una línea es cantidad × precio de 4 decimales, redondeado una sola vez a centavos', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1000 }), // cantidad entera
        fc.integer({ min: 1, max: 100_000_000 }).filter((k) => k % 100 !== 0), // precio en diezmilésimos, con fracción de centavo
        (cantidad, k) => {
          const precio = k / 10_000; // el double más cercano a k/10^4: su texto corto es el decimal exacto
          const { lineas } = calcularDocumento([{ descripcion: 'Artículo', cantidad, precioUnitario: precio, isv: 'EXENTO' }]);
          // cantidad × k / 100 centavos, la mitad sube
          const esperado = (BigInt(cantidad) * BigInt(k) * 2n + 100n) / 200n;
          expect(BigInt(Math.round(lineas[0]!.importe * 100)), `${cantidad} × ${precio}`).toBe(esperado);
        },
      ),
      { seed: SEMILLA, numRuns: CORRIDAS },
    );
  });

  it('B03: un number con ruido binario (más de 4 decimales en su texto) se rechaza en vez de redondearse', () => {
    const conRuido = fc
      .tuple(fc.integer({ min: 1, max: 99_999 }), fc.integer({ min: 1, max: 99_999 }))
      .map(([a, b]) => a / 100 + b / 100)
      .filter((x) => (String(x).split('.')[1] ?? '').length > 4);
    fc.assert(
      fc.property(conRuido, (precio) => {
        expect(() => calcularDocumento([{ descripcion: 'Artículo', cantidad: 1, precioUnitario: precio }]), String(precio)).toThrow();
      }),
      { seed: SEMILLA, numRuns: 300 },
    );
  });
});
