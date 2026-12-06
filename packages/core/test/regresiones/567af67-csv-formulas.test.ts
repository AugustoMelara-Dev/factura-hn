/**
 * Regresión de 567af67: inyección de fórmulas en CSV. El libro de ventas y la exportación CSV no neutralizaban un
 * nombre de cliente que empieza con `= + - @` (o tabulador/retorno): Excel lo ejecutaba como fórmula.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AlmacenFiscalMemoria, emitir, exportarTexto, libroVentasCSV, registrarAutorizacion } from '../../src';

const SEMILLA = 56767;
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const formula = fc.tuple(fc.constantFrom('=', '+', '-', '@'), fc.stringMatching(/^[A-Za-z0-9()+*]{0,12}$/)).map(([s, r]) => `${s}${r}`);

/** Lector CSV (RFC 4180): devuelve los registros con sus campos ya sin comillas. */
function leerCSV(texto: string): string[][] {
  const registros: string[][] = [];
  let campo = '', registro: string[] = [], comillas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i]!;
    if (comillas) {
      if (c === '"' && texto[i + 1] === '"') { campo += '"'; i++; } else if (c === '"') comillas = false; else campo += c;
    } else if (c === '"') comillas = true;
    else if (c === ',') { registro.push(campo); campo = ''; }
    else if (c === '\n') { registro.push(campo); registros.push(registro); campo = ''; registro = []; }
    else campo += c;
  }
  if (campo !== '' || registro.length) { registro.push(campo); registros.push(registro); }
  return registros;
}

describe('567af67: CSV sin fórmulas', () => {
  it('B24: en el libro de ventas en CSV, un nombre de cliente que empieza con = + - @ sale neutralizado con «\'»', () => {
    fc.assert(
      fc.property(formula, (nombre) => {
        const csv = libroVentasCSV([{
          fecha: '2026-11-18', tipoDocumento: 'Factura', numero: '000-001-01-00000001', cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01',
          clienteNombre: nombre, clienteRTN: '', moneda: 'HNL', tipoCambio: null, totalMonedaOriginal: 1, importeExonerado: 0,
          importeExento: 1, importeGravado0: 0, importeGravado15: 0, importeGravado18: 0, isv15: 0, isv18: 0, total: 1, anulado: false,
        }]).replace(/^\uFEFF/, '');
        const [enc, fila] = leerCSV(csv);
        expect(fila![enc!.indexOf('Cliente')], nombre).toBe(`'${nombre}`);
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });

  it('B24: en la exportación CSV, el nombre del cliente que empieza con = + - @ sale neutralizado con «\'»', async () => {
    const almacen = new AlmacenFiscalMemoria();
    await registrarAutorizacion(almacen, {
      // La exportación deja fuera los documentos de prueba: CAI inventado, sin el prefijo de prueba.
      cai: 'FICTICIO-SIN-VALOR-0000-01', prueba: false, tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
      rangoInicial: 1, rangoFinal: 10_000, fechaLimiteEmision: '2027-06-30',
    } as Parameters<typeof registrarAutorizacion>[1]);
    await fc.assert(
      fc.asyncProperty(formula, async (nombre) => {
        const doc = await emitir(
          { emisor: EMISOR, cliente: { nombre }, lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }] },
          { almacen, establecimiento: '000', puntoEmision: '001' },
        );
        const [enc, ...filas] = leerCSV(exportarTexto([doc], { formato: 'csv' }).replace(/^\uFEFF/, '').replace(/^#.*\n/, ''));
        const fila = filas.find((f) => f.includes(doc.numero))!;
        expect(fila[enc!.indexOf('clienteNombre')], nombre).toBe(`'${nombre}`);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });
});
