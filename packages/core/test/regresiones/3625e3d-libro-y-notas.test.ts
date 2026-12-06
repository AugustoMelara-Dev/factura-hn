/**
 * Regresiones de 3625e3d (revisión previa a la 0.2.0):
 * - B42: el libro de ventas sumaba los importes de un documento en dólares como si fueran lempiras.
 * - B43: el CSV del libro no entrecomillaba un texto con retorno de carro, que partía la fila.
 * - B44: una nota de crédito por encima del original, o con ISV a una tasa que el original no tenía, se emitía sin
 *   aviso. (Hoy esos casos son un error; la propiedad acepta aviso o rechazo, nunca el silencio.)
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AlmacenFiscalMemoria, emitir, filaLibroVentas, libroVentasCSV, registrarAutorizacion, resumenVentas } from '../../src';

const SEMILLA = 36253;
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const CLIENTE = { nombre: 'Cliente de Prueba', rtn: '99990000000002' };
const caiDe = (tipo: string) => `DEMO00-NO-VALIDO-0000-0000-0000-${tipo}`;
const texto = (c: number): string => `${Math.trunc(c / 100)}.${String(c % 100).padStart(2, '0')}`;
const cent = (n: number): bigint => BigInt(Math.round(n * 100));

async function almacenCon(...tipos: Array<'01' | '06'>) {
  const almacen = new AlmacenFiscalMemoria();
  for (const tipo of tipos) {
    await registrarAutorizacion(almacen, {
      cai: caiDe(tipo), prueba: true, tipoDocumento: tipo, establecimiento: '000', puntoEmision: '001',
      rangoInicial: 1, rangoFinal: 1000, fechaLimiteEmision: '2027-06-30',
    } as Parameters<typeof registrarAutorizacion>[1]);
  }
  return almacen;
}
const caja = (almacen: AlmacenFiscalMemoria) => ({ almacen, establecimiento: '000', puntoEmision: '001' });

describe('3625e3d: libro en lempiras y avisos de la nota de crédito', () => {
  it('B42: cada importe de un documento en dólares entra al libro convertido a lempiras con su tipo de cambio', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 10_000_000 }), // precio en centavos de dólar
        fc.integer({ min: 1_000_000, max: 40_000_000 }), // tipo de cambio en millonésimas (1.000000 a 40.000000)
        fc.constantFrom('ISV15' as const, 'ISV18' as const, 'EXENTO' as const),
        async (precio, tcMillonesimas, isv) => {
          const almacen = await almacenCon('01');
          const tipoCambio = (tcMillonesimas / 1_000_000).toFixed(6);
          const doc = await emitir(
            { emisor: EMISOR, cliente: CLIENTE, moneda: 'USD', tipoCambio, lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: texto(precio), isv }] },
            caja(almacen),
          );
          const fila = filaLibroVentas(doc);
          // centavos de dólar × millonésimas / 10^6, la mitad sube (Art. 9)
          const enLempiras = (v: number) => (cent(v) * BigInt(tcMillonesimas) * 2n + 1_000_000n) / 2_000_000n;
          for (const campo of ['importeExento', 'importeGravado15', 'importeGravado18', 'isv15', 'isv18', 'total'] as const) {
            expect(cent(fila[campo]), `${campo}: USD ${doc.totales[campo]} a ${tipoCambio}`).toBe(enLempiras(doc.totales[campo]));
          }
          expect(cent(resumenVentas([fila]).total)).toBe(enLempiras(doc.totales.total));
        },
      ),
      { seed: SEMILLA, numRuns: 150 },
    );
  });

  it('B43: con cualquier texto en el cliente (comillas, comas, \\r, \\n), el CSV conserva una fila por documento', () => {
    const caracter = fc.constantFrom('a', 'Z', ' ', ',', '"', '\r', '\n', '=', 'ñ', '1');
    const nombre = fc.array(caracter, { minLength: 1, maxLength: 12 }).map((cs) => cs.join(''));
    fc.assert(
      fc.property(fc.array(nombre, { minLength: 1, maxLength: 5 }), (nombres) => {
        const filas = nombres.map((clienteNombre, i) => ({
          fecha: '2026-11-18', tipoDocumento: 'Factura', numero: `000-001-01-${String(i + 1).padStart(8, '0')}`, cai: caiDe('01'),
          clienteNombre, clienteRTN: '', moneda: 'HNL', tipoCambio: null, totalMonedaOriginal: 1, importeExonerado: 0,
          importeExento: 1, importeGravado0: 0, importeGravado15: 0, importeGravado18: 0, isv15: 0, isv18: 0, total: 1, anulado: false,
        }));
        const registros = leerCSV(libroVentasCSV(filas).replace(/^﻿/, ''));
        expect(registros.length, JSON.stringify(nombres)).toBe(filas.length + 1);
        for (const r of registros) expect(r.length, JSON.stringify(nombres)).toBe(registros[0]!.length);
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });

  it('B44: una nota de crédito por encima del original o con una tasa que el original no tiene nunca se emite en silencio', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }), // precio del original (ISV 15 %)
        fc.oneof(
          // más que el original, a la misma tasa
          fc.integer({ min: 1, max: 1_000_000 }).map((extra) => ({ extra, isv: 'ISV15' as const })),
          // dentro del monto, pero al 18 %, que el original no tiene
          fc.constant({ extra: null, isv: 'ISV18' as const }),
        ),
        async (precio, caso) => {
          const almacen = await almacenCon('01', '06');
          const original = await emitir(
            { emisor: EMISOR, cliente: CLIENTE, lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: texto(precio) }] },
            caja(almacen),
          );
          const precioNota = caso.extra === null ? Math.max(1, Math.floor(precio / 2)) : precio + caso.extra;
          const r = await emitir(
            {
              tipoDocumento: '06', emisor: EMISOR, cliente: CLIENTE, motivo: 'Devolución',
              referencia: { cai: original.cai, numero: original.numero, fecha: original.fechaEmision },
              lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: texto(precioNota), isv: caso.isv }],
            },
            caja(almacen),
          ).then((doc) => ({ doc }), (e: unknown) => ({ e }));
          // Aviso (3625e3d) o error (0f61444 en adelante) con el código de la regla, nunca un documento sin él.
          const problemas = 'doc' in r ? r.doc.advertencias : ((r.e as { errores?: Array<{ codigo: string }> }).errores ?? []);
          const codigos = problemas.map((p) => p.codigo).join(',');
          expect(codigos, `nota de ${texto(precioNota)} ${caso.isv} sobre ${texto(precio)} al 15 %`).toMatch(/NOTA_(SUPERA_ORIGINAL|TASA_DISTINTA)/);
        },
      ),
      { seed: SEMILLA, numRuns: 150 },
    );
  });
});

/** Lector CSV (RFC 4180, como Excel): fuera de comillas, \r, \n o \r\n terminan el registro. */
function leerCSV(texto: string): string[][] {
  const registros: string[][] = [];
  let campo = '', registro: string[] = [], comillas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i]!;
    if (comillas) {
      if (c === '"' && texto[i + 1] === '"') { campo += '"'; i++; } else if (c === '"') comillas = false; else campo += c;
    } else if (c === '"') comillas = true;
    else if (c === ',') { registro.push(campo); campo = ''; }
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && texto[i + 1] === '\n') i++;
      registro.push(campo); registros.push(registro); campo = ''; registro = [];
    } else campo += c;
  }
  if (campo !== '' || registro.length) { registro.push(campo); registros.push(registro); }
  return registros;
}
