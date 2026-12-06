/**
 * Regresión de d20e332: el aviso de renovación del CAI salía a 30 días de la fecha límite, pero el Art. 59 da una
 * ventana de dos meses para solicitar la nueva autorización. Hoy la ventana son los dos meses de calendario
 * previos a la fecha límite (al menos 59 días, a lo sumo 62).
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { estadoAutorizacion, type AutorizacionCAI } from '../../src';

const SEMILLA = 2033;
const DIA = 86_400_000;
const fecha = (ms: number) => new Date(ms).toISOString().slice(0, 10);

describe('d20e332: aviso de renovación dentro de los dos meses del Art. 59', () => {
  it('B08: hasta 59 días antes de la fecha límite hay AVISO_VENCIMIENTO; desde 63 días antes, no', () => {
    fc.assert(
      fc.property(fc.integer({ min: Date.parse('2026-01-01'), max: Date.parse('2030-12-31') }), fc.integer({ min: 0, max: 120 }), (limiteMs, antes) => {
        fc.pre(antes <= 59 || antes >= 63);
        const limite = fecha(Math.floor(limiteMs / DIA) * DIA);
        const hoy = fecha(Date.parse(limite) - antes * DIA);
        const aut: AutorizacionCAI = {
          cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
          rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: limite,
        };
        const avisa = estadoAutorizacion(aut, null, { hoy }).alertas.some((a) => a.codigo === 'AVISO_VENCIMIENTO');
        expect(avisa, `hoy ${hoy}, límite ${limite} (${antes} días)`).toBe(antes <= 59);
      }),
      { seed: SEMILLA, numRuns: 2000 },
    );
  });
});
