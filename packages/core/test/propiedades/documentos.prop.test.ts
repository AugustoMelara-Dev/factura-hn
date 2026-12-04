/**
 * Propiedades sobre documentos reales, emitidos con el código real sobre el almacén en memoria (ver secuencias.ts):
 * correlativos dentro del rango y sin huecos, nada fuera del rango ni después de la fecha límite, notas de crédito
 * dentro del saldo, en lempiras y con RTN, anulados que no cambian, total en letras que se lee de vuelta y totales
 * con el redondeo del Art. 9. Los mismos invariantes se comprueban en SQLite y Postgres en
 * packages/postgres/test/propiedades/equivalencia.prop.test.ts.
 */
import { describe, it } from 'vitest';
import { AlmacenFiscalMemoria } from '../../src';
import { corridas, fc, TIEMPO } from './config';
import { ejecutar, secuencias, verificarInvariantes } from './secuencias';

describe('documentos reales: secuencias generadas sobre el almacén en memoria', () => {
  it('correlativos, rango y fecha límite, saldo de notas de crédito, anulados, letras y totales', async () => {
    await fc.assert(
      fc.asyncProperty(secuencias(), async (s) => {
        const almacenes = [new AlmacenFiscalMemoria(), new AlmacenFiscalMemoria()];
        verificarInvariantes(await ejecutar(s, { almacen: (t) => almacenes[t]! }));
      }),
      { numRuns: corridas(0.5) },
    );
  }, TIEMPO * 2);
});
