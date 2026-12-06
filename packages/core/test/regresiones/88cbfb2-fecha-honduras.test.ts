/**
 * Regresión de 88cbfb2: la fecha de emisión la ponía el integrador (se podía retrofechar o adelantar) y, sin ella,
 * se tomaba la fecha de la zona del servidor en vez de la de America/Tegucigalpa (UTC−6, sin horario de verano).
 *
 * CAI: el commit anterior exige la forma hexadecimal 6-6-6-6-6-2; se usa el CAI de ejemplo de las pruebas del
 * repositorio, que no es de ninguna resolución.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { validarEntrada, type AutorizacionCAI } from '../../src';

const SEMILLA = 88;
const AUT: AutorizacionCAI = {
  cai: 'A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
  rangoInicial: 1, rangoFinal: 1000, fechaLimiteEmision: '2027-12-31',
};
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const LINEAS = [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }];
const DESDE = Date.parse('2026-01-01T00:00:00Z');
const HASTA = Date.parse('2027-06-30T00:00:00Z');
/** Fecha en Honduras (UTC−6 todo el año). */
const enHonduras = (ms: number) => new Date(ms - 6 * 3_600_000).toISOString().slice(0, 10);

describe('88cbfb2: fecha de emisión desde el reloj de Honduras', () => {
  it('B05: una fecha de emisión que no es hoy en Honduras se rechaza; la de hoy en Honduras se acepta', () => {
    fc.assert(
      fc.property(fc.integer({ min: DESDE, max: HASTA }), fc.integer({ min: -400, max: 400 }).filter((d) => d !== 0), (ms, dias) => {
        const reloj = () => new Date(ms);
        const hoy = enHonduras(ms);
        const otra = enHonduras(ms + dias * 86_400_000);
        const v = validarEntrada({ emisor: EMISOR, fechaEmision: otra, lineas: LINEAS }, AUT, { reloj } as Parameters<typeof validarEntrada>[2]);
        expect(v.errores.map((e) => e.codigo), `hoy ${hoy}, fechaEmision ${otra}`).toContain('FECHA_EMISION_NO_ES_HOY');
        // La fecha de hoy en Honduras sí vale, aunque en UTC ya sea otro día.
        const deHoy = validarEntrada({ emisor: EMISOR, fechaEmision: hoy, lineas: LINEAS }, AUT, { reloj } as Parameters<typeof validarEntrada>[2]);
        expect(deHoy.errores.map((e) => e.codigo), `hoy ${hoy} a las ${new Date(ms).toISOString()}`).not.toContain('FECHA_EMISION_NO_ES_HOY');
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });
});
