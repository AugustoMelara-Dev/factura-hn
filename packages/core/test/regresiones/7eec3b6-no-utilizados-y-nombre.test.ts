/**
 * Regresiones de 7eec3b6 (revisión independiente de la matriz), núcleo:
 * - B11: noUtilizadosDelAlmacen tomaba el último número de toda la serie: si la serie saltó los números de una
 *   autorización vencida y siguió en la siguiente, esos números saltados no se reportaban (Art. 42).
 * - B13: CLIENTE_NOMBRE salía dos veces en una nota con RTN sin nombre.
 *
 * CAI de la autorización «real» de B11: inventado, sin el prefijo de prueba, porque las autorizaciones de prueba no
 * se reportan al SAR.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AlmacenFiscalMemoria, emitir, noUtilizadosDelAlmacen, registrarAutorizacion, validarEntrada, type AutorizacionCAI } from '../../src';

const SEMILLA = 7633;
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const LINEAS = [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }];
const caja = { establecimiento: '000', puntoEmision: '001' };

describe('7eec3b6: no utilizados de una autorización vencida y nombre del adquirente', () => {
  it('B11: los números que la serie saltó de una autorización vencida se reportan aunque la serie siga en la siguiente', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 30 }), fc.nat(), fc.integer({ min: 1, max: 5 }), async (largo, k, despues) => {
        const usados = 1 + (k % (largo - 1)); // deja al menos un número sin usar en la vencida
        const almacen = new AlmacenFiscalMemoria();
        const vieja: AutorizacionCAI = { cai: 'FICTICIO-SIN-VALOR-0001-01', tipoDocumento: '01', ...caja, rangoInicial: 1, rangoFinal: largo, fechaLimiteEmision: '2026-11-20' };
        await registrarAutorizacion(almacen, vieja);
        for (let i = 0; i < usados; i++) await emitir({ emisor: EMISOR, lineas: LINEAS }, { almacen, ...caja });
        await registrarAutorizacion(almacen, { ...vieja, cai: 'FICTICIO-SIN-VALOR-0002-01', rangoInicial: largo + 1, rangoFinal: largo + 100, fechaLimiteEmision: '2027-06-30' });
        const reloj = () => new Date('2026-11-22T12:00:00-06:00'); // la vieja ya venció
        for (let i = 0; i < despues; i++) await emitir({ emisor: EMISOR, lineas: LINEAS }, { almacen, ...caja, opciones: { reloj } });
        const r = await noUtilizadosDelAlmacen(almacen, '000-001-01', { hoy: '2026-11-23' });
        const deLaVieja = r.filter((x) => x.cai === vieja.cai).map((x) => [x.desde, x.hasta]);
        expect(deLaVieja, `rango 1–${largo}, usados ${usados}, después ${despues}`).toEqual([[usados + 1, largo]]);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B13: una nota con RTN y sin nombre lleva CLIENTE_NOMBRE una sola vez', () => {
    const aut = (tipo: '06' | '07'): AutorizacionCAI => ({
      cai: `DEMO00-NO-VALIDO-0000-0000-0000-${tipo}`, tipoDocumento: tipo, ...caja, rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-06-30',
    });
    fc.assert(
      fc.property(fc.constantFrom('06' as const, '07' as const), fc.constantFrom(undefined, '', ' ', '   '), (tipo, nombre) => {
        const v = validarEntrada({
          tipoDocumento: tipo, emisor: EMISOR, motivo: 'Ajuste', lineas: LINEAS,
          cliente: { rtn: '99990000000002', ...(nombre !== undefined ? { nombre } : {}) },
          referencia: { cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', numero: '000-001-01-00000001', fecha: '2026-11-18' },
        }, aut(tipo));
        expect(v.errores.filter((e) => e.codigo === 'CLIENTE_NOMBRE').length, `${tipo} nombre=${JSON.stringify(nombre)}`).toBe(1);
      }),
      { seed: SEMILLA, numRuns: 50 },
    );
  });
});
