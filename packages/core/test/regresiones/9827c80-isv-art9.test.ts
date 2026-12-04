/**
 * Regresión de 9827c80: con precios con ISV incluido, el ISV impreso salía por diferencia (precio − base) y no como
 * la tasa × la base impresa redondeada con la regla del Art. 9 de la Ley del ISV (fracción ≥ 0.005 sube). En el
 * 4.35 % de los montos al 15 % y el 6.78 % al 18 % quedaba 1 centavo por encima.
 *
 * Propiedad: para cualquier conjunto de líneas con ISV incluido, isvT = redondeo Art. 9 de gravadoT × T / 100 y el
 * total nunca supera la suma de los precios.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { calcularDocumento } from '../../src';

const SEMILLA = 9827;
const CORRIDAS = 1000;

/** Art. 9: base × tasa / 100 redondeado a centavos, la mitad sube (en centavos enteros, sin flotante). */
const art9 = (baseCentavos: bigint, tasa: number): bigint => (baseCentavos * BigInt(tasa) * 2n + 100n) / 200n;
const centavos = (n: number): bigint => BigInt(Math.round(n * 100));
const texto = (c: number): string => `${Math.trunc(c / 100)}.${String(c % 100).padStart(2, '0')}`;

describe('9827c80: ISV con el redondeo del Art. 9 (precios con ISV incluido)', () => {
  it('B04: el ISV impreso es la tasa × la base impresa (Art. 9) y el total no supera los precios', () => {
    const linea = fc.record({
      precio: fc.integer({ min: 1, max: 10_000_000 }), // L 0.01 a L 100,000.00
      isv: fc.constantFrom('ISV15' as const, 'ISV18' as const),
    });
    fc.assert(
      fc.property(fc.array(linea, { minLength: 1, maxLength: 4 }), (lineas) => {
        const { totales } = calcularDocumento(
          lineas.map((l) => ({ descripcion: 'Artículo', cantidad: '1', precioUnitario: texto(l.precio), isv: l.isv })),
          { preciosIncluyenISV: true },
        );
        expect(centavos(totales.isv15), `ISV 15 % de ${totales.importeGravado15}`).toBe(art9(centavos(totales.importeGravado15), 15));
        expect(centavos(totales.isv18), `ISV 18 % de ${totales.importeGravado18}`).toBe(art9(centavos(totales.importeGravado18), 18));
        const suma = lineas.reduce((s, l) => s + BigInt(l.precio), 0n);
        expect(centavos(totales.total) <= suma).toBe(true);
      }),
      { seed: SEMILLA, numRuns: CORRIDAS },
    );
  });
});
