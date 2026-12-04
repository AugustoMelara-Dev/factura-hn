/**
 * Regresiones de 39072d8 (hallazgos de las pruebas de propiedades y de mutación):
 * - B100: de 10^12 en adelante el monto en letras decía «UN MILLÓN MILLONES» en vez de «UN BILLÓN» (escala larga).
 * - B101: un total mayor que L 9,999,999,999,999.99 lanzaba RangeError a mitad del cálculo, sin MONTO_FUERA_DE_RANGO.
 * - B102: en dólares, un total en lempiras por encima del tope se aceptaba.
 * - B103: leerExportacionJSONL lanzaba SyntaxError sin número de línea y aceptaba líneas JSON que no eran objetos.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { calcularDocumento, ErrorCalculo, enteroALetras, leerExportacionJSONL, validarEntrada, validarLineas, type DocumentoEntrada } from '../../src';

const SEMILLA = 39072;
const MAXIMO = 10n ** 15n - 1n; // centavos: L 9,999,999,999,999.99

/** Lee de vuelta un entero escrito en letras (español, escala larga). */
function letrasAEntero(texto: string): number {
  const valores: Record<string, number> = {
    CERO: 0, UN: 1, UNO: 1, DOS: 2, TRES: 3, CUATRO: 4, CINCO: 5, SEIS: 6, SIETE: 7, OCHO: 8, NUEVE: 9, DIEZ: 10, ONCE: 11,
    DOCE: 12, TRECE: 13, CATORCE: 14, QUINCE: 15, DIECISÉIS: 16, DIECISIETE: 17, DIECIOCHO: 18, DIECINUEVE: 19, VEINTE: 20,
    VEINTIÚN: 21, VEINTIUNO: 21, VEINTIDÓS: 22, VEINTITRÉS: 23, VEINTICUATRO: 24, VEINTICINCO: 25, VEINTISÉIS: 26,
    VEINTISIETE: 27, VEINTIOCHO: 28, VEINTINUEVE: 29, TREINTA: 30, CUARENTA: 40, CINCUENTA: 50, SESENTA: 60, SETENTA: 70,
    OCHENTA: 80, NOVENTA: 90, CIEN: 100, CIENTO: 100, DOSCIENTOS: 200, TRESCIENTOS: 300, CUATROCIENTOS: 400, QUINIENTOS: 500,
    SEISCIENTOS: 600, SETECIENTOS: 700, OCHOCIENTOS: 800, NOVECIENTOS: 900,
  };
  let resultado = 0, millones = 0, miles = 0, actual = 0;
  for (const palabra of texto.split(' ')) {
    if (palabra === 'Y') continue;
    if (palabra in valores) actual += valores[palabra]!;
    else if (palabra === 'MIL') { miles += (actual || 1) * 1000; actual = 0; }
    else if (palabra === 'MILLÓN' || palabra === 'MILLONES') { millones += (miles + actual) * 1e6; miles = 0; actual = 0; }
    else if (palabra === 'BILLÓN' || palabra === 'BILLONES') { resultado += (millones + miles + actual) * 1e12; millones = 0; miles = 0; actual = 0; }
    else throw new Error(`palabra desconocida: ${palabra}`);
  }
  return resultado + millones + miles + actual;
}

describe('39072d8: letras, tope técnico y lectura del jsonl', () => {
  it('B100: cualquier entero hasta 10^15 − 1 escrito en letras se lee de vuelta como el mismo entero', () => {
    fc.assert(
      fc.property(fc.oneof(fc.integer({ min: 0, max: 1e12 - 1 }), fc.integer({ min: 1e12, max: 1e15 - 1 })), (n) => {
        const texto = enteroALetras(n);
        expect(letrasAEntero(texto), `${n} → ${texto}`).toBe(n);
      }),
      { seed: SEMILLA, numRuns: 3000 },
    );
  });

  it('B101: un total por encima de L 9,999,999,999,999.99 es MONTO_FUERA_DE_RANGO (ErrorCalculo), nunca un RangeError', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            cantidad: fc.integer({ min: 1, max: 1000 }),
            precio: fc.bigInt({ min: 10n ** 9n, max: 10n ** 12n }), // lempiras enteros
            isv: fc.constantFrom('ISV15' as const, 'ISV18' as const, 'EXENTO' as const),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        (lineas) => {
          const entrada = lineas.map((l) => ({ descripcion: 'Artículo', cantidad: String(l.cantidad), precioUnitario: String(l.precio), isv: l.isv }));
          // Cota inferior del total: la suma de los importes sin ISV.
          const base = lineas.reduce((s, l) => s + BigInt(l.cantidad) * l.precio * 100n, 0n);
          const codigos = validarLineas(entrada).map((p) => p.codigo);
          if (base > MAXIMO) {
            expect(codigos, `base ${base}`).toContain('MONTO_FUERA_DE_RANGO');
            expect(() => calcularDocumento(entrada)).toThrow(ErrorCalculo);
          } else if (codigos.length === 0) {
            expect(() => calcularDocumento(entrada)).not.toThrow();
          } else {
            expect(() => calcularDocumento(entrada)).toThrow(ErrorCalculo);
          }
        },
      ),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });

  it('B102: en dólares, MONTO_FUERA_DE_RANGO aparece exactamente cuando el total en lempiras supera el tope', () => {
    const AUT = {
      cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', prueba: true, tipoDocumento: '01' as const, establecimiento: '000', puntoEmision: '001',
      rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-06-30',
    };
    fc.assert(
      fc.property(
        // precio en centavos de dólar (exento): el total en dólares cabe; en lempiras puede caber o no
        fc.bigInt({ min: 10n ** 12n, max: MAXIMO }),
        fc.integer({ min: 1_000_000, max: 40_000_000 }), // tipo de cambio en millonésimas
        (precio, tc) => {
          const entrada: DocumentoEntrada = {
            emisor: {
              rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
              direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
              correo: 'ventas@ejemplo.example',
            },
            cliente: { nombre: 'Cliente de Prueba', rtn: '99990000000002' },
            moneda: 'USD',
            tipoCambio: (tc / 1e6).toFixed(6),
            lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: `${precio / 100n}.${String(precio % 100n).padStart(2, '0')}`, isv: 'EXENTO' }],
          };
          const lempiras = (precio * BigInt(tc) * 2n + 1_000_000n) / 2_000_000n;
          const fuera = validarEntrada(entrada, AUT as Parameters<typeof validarEntrada>[1]).errores.some((e) => e.codigo === 'MONTO_FUERA_DE_RANGO');
          expect(fuera, `USD ${precio} centavos × ${tc / 1e6} = L ${lempiras} centavos`).toBe(lempiras > MAXIMO);
        },
      ),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });

  it('B103: una línea del jsonl que no es JSON, o no es un objeto, lanza un error con su número de línea', () => {
    const buena = fc.constantFrom('{"numero":"000-001-01-00000001"}', '{"a":1}', '', '   ');
    const mala = fc.constantFrom('{roto', '5', 'null', '[]', '"texto"', 'true', '{"a":');
    fc.assert(
      fc.property(fc.array(buena, { maxLength: 6 }), mala, fc.array(buena, { maxLength: 3 }), fc.boolean(), (antes, linea, despues, crlf) => {
        const texto = [...antes, linea, ...despues].join(crlf ? '\r\n' : '\n');
        let error: unknown;
        try {
          leerExportacionJSONL(texto);
        } catch (e) {
          error = e;
        }
        expect(error, JSON.stringify(texto)).toBeInstanceOf(SyntaxError);
        expect((error as { linea?: number }).linea, JSON.stringify(texto)).toBe(antes.length + 1);
        expect((error as Error).message).toContain(`Línea ${antes.length + 1}`);
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });
});
