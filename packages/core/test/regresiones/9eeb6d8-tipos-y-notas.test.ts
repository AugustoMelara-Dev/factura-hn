/**
 * Regresiones de 9eeb6d8:
 * - B01: la tabla de tipos de documento era la anterior al Acuerdo 609-2017 (Nota de Crédito 07 y de Débito 08 en vez
 *   de 06 y 07).
 * - B02: las notas no exigían el RTN del adquirente ni la moneda nacional (Arts. 26 y 28).
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TIPOS_DOCUMENTO, validarEntrada } from '../../src';

const SEMILLA = 9668;

/** Tabla del texto consolidado (reforma del Acuerdo 609-2017). */
const VIGENTE: Record<string, string> = {
  '01': 'Factura',
  '04': 'Recibo por Honorarios Profesionales',
  '05': 'Comprobante de Retención',
  '06': 'Nota de Crédito',
  '07': 'Nota de Débito',
  '08': 'Guía de Remisión',
  '09': 'Ticket',
  '10': 'Factura Prevalorada',
  '11': 'Boleta de Compra',
  '12': 'Constancia de Donación',
};

type Validar = typeof validarEntrada;
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const autorizacion = (tipo: string) => ({
  cai: 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-01', tipoDocumento: tipo, establecimiento: '000', puntoEmision: '001',
  rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-06-30',
});
const codigos = (entrada: Record<string, unknown>, tipo: string) =>
  validarEntrada(entrada as unknown as Parameters<Validar>[0], autorizacion(tipo) as unknown as Parameters<Validar>[1]).errores.map((e) => e.codigo);

describe('9eeb6d8: códigos de tipo vigentes y reglas de las notas', () => {
  it('B01: cada código de la tabla vigente tiene su nombre, y 06/07 son las notas de crédito y débito', () => {
    fc.assert(
      fc.property(fc.constantFrom(...Object.keys(VIGENTE)), (codigo) => {
        expect((TIPOS_DOCUMENTO as Record<string, string>)[codigo], codigo).toBe(VIGENTE[codigo]);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B02: una nota sin RTN del adquirente, o en moneda extranjera, tiene error de validación', () => {
    // Los códigos de las notas se toman de la tabla de la propia biblioteca, para no mezclar este defecto con B01.
    const notas = Object.entries(TIPOS_DOCUMENTO as Record<string, string>)
      .filter(([, nombre]) => nombre === 'Nota de Crédito' || nombre === 'Nota de Débito')
      .map(([codigo]) => codigo);
    expect(notas).toHaveLength(2);
    fc.assert(
      fc.property(
        fc.constantFrom(...notas),
        fc.boolean(),
        fc.constantFrom('HNL', 'USD'),
        (tipo, conRTN, moneda) => {
          const entrada: Record<string, unknown> = {
            tipoDocumento: tipo,
            emisor: EMISOR,
            cliente: conRTN ? { nombre: 'Cliente de Prueba', rtn: '99990000000002' } : { nombre: 'Cliente de Prueba' },
            moneda,
            referencia: { cai: 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-01', numero: '000-001-01-00000001', fecha: '2026-11-01' },
            motivo: 'Devolución',
            lineas: [{ descripcion: 'Artículo', cantidad: 1, precioUnitario: 10, isv: 'EXENTO' }],
          };
          if (moneda === 'USD') entrada.tipoCambio = 24.5;
          const errores = codigos(entrada, tipo);
          expect(errores.includes('NOTA_CLIENTE_RTN'), `${tipo} conRTN=${conRTN}: ${errores}`).toBe(!conRTN);
          expect(errores.includes('NOTA_MONEDA'), `${tipo} ${moneda}: ${errores}`).toBe(moneda !== 'HNL');
        },
      ),
      { seed: SEMILLA, numRuns: 100 },
    );
  });
});
