/**
 * Regresión de 761e7b6: el CAI se validaba con un patrón hexadecimal 6-6-6-6-6-2 que no tiene fuente normativa
 * (el Reglamento define el CAI sin fijar su formato, Art. 4). Un CAI con letras fuera de A-F o con otra agrupación
 * recibía CAI_FORMATO_ADVERTENCIA (y CAI_FORMATO con caiEstricto). Ahora, por defecto, se acepta sin problemas
 * cualquier serie de letras, dígitos y guiones entre grupos.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { validarAutorizacion, type AutorizacionCAI } from '../../src';

const SEMILLA = 7617;

describe('761e7b6: CAI sin patrón hexadecimal por defecto', () => {
  it('B07: un CAI alfanumérico en grupos separados por guiones no tiene ningún problema de formato sin caiEstricto', () => {
    const grupo = fc.stringMatching(/^[0-9A-Z]{1,8}$/);
    fc.assert(
      fc.property(fc.array(grupo, { minLength: 1, maxLength: 7 }), (grupos) => {
        const cai = grupos.join('-');
        const aut: AutorizacionCAI = {
          cai, tipoDocumento: '01', establecimiento: '000', puntoEmision: '001', rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-06-30',
        };
        expect(validarAutorizacion(aut).filter((p) => p.codigo.startsWith('CAI_FORMATO')).map((p) => p.codigo), cai).toEqual([]);
      }),
      { seed: SEMILLA, numRuns: 1000 },
    );
  });
});
