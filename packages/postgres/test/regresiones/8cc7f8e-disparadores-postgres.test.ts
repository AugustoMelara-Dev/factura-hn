/**
 * Regresiones de 8cc7f8e en el adaptador Postgres: la base valida las transiciones fiscales aunque se escriba con SQL
 * directo.
 * - B160: `fhn_solo_anular` solo corría BEFORE UPDATE: se podía insertar un documento ya ANULADO.
 * - B161: no se exigía que `estado` coincidiera con `datos->>'estado'` ni que un EMITIDO no trajera `anulacion`.
 * - B162: se podía pasar a ANULADO sin motivo, fecha y hora de la anulación en el JSON.
 *
 * Requiere FHN_PG_URL; el archivo usa su propio esquema.
 */
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emitir, registrarAutorizacion, type DocumentoFiscal } from 'factura-hn';
import { AlmacenPostgres } from '../../src';

const URL_PG = process.env.FHN_PG_URL;
const ESQUEMA = 'reg_8cc7f8e';
const SEMILLA = 8716;
const TENANT = 'reg-8cc7f8e';
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const ANULACION = { motivo: 'Error de captura', fecha: '2026-11-18', hora: '10:00' };

describe.skipIf(!URL_PG)('8cc7f8e: disparadores y restricciones de Postgres', () => {
  let pool: pg.Pool;
  const docs: DocumentoFiscal[] = [];
  const falla = async (sql: string, parametros: unknown[]) => {
    const c = await pool.connect();
    try {
      await c.query(sql, parametros);
      return false;
    } catch {
      return true;
    } finally {
      c.release();
    }
  };

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: URL_PG });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS ${ESQUEMA} CASCADE`);
    await c.query(`CREATE SCHEMA ${ESQUEMA}`);
    await c.end();
    pool = new pg.Pool({ connectionString: URL_PG, max: 4, options: `-c search_path=${ESQUEMA}` });
    const almacen = new AlmacenPostgres(pool, { tenant: TENANT });
    await almacen.migrar();
    await registrarAutorizacion(almacen, {
      cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
      rangoInicial: 1, rangoFinal: 500, fechaLimiteEmision: '2027-06-30',
    } as Parameters<typeof registrarAutorizacion>[1]);
    for (let i = 0; i < 30; i++) {
      docs.push(await emitir(
        { emisor: EMISOR, lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }] },
        { almacen, establecimiento: '000', puntoEmision: '001' },
      ));
    }
  });
  afterAll(async () => {
    await pool?.end();
  });

  const insertar = (numero: string, correlativo: number, estado: string, datos: unknown) =>
    falla(
      'INSERT INTO fhn_documentos (tenant, numero, identificador, correlativo, fecha_emision, estado, datos) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [TENANT, numero, '000-001-01', correlativo, docs[0]!.fechaEmision, estado, JSON.stringify(datos)],
    );

  it('B160: un documento nuevo insertado ya ANULADO se rechaza', async () => {
    let correlativo = 1000;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom<unknown>(ANULACION, undefined, { motivo: 'Otro motivo', fecha: '2026-11-17', hora: '09:30' }), async (anulacion) => {
        correlativo++;
        const numero = `000-001-01-${String(correlativo).padStart(8, '0')}`;
        const datos: Record<string, unknown> = { ...docs[0]!, numero, correlativo, estado: 'ANULADO' };
        if (anulacion !== undefined) datos.anulacion = anulacion;
        expect(await insertar(numero, correlativo, 'ANULADO', datos), JSON.stringify(anulacion)).toBe(true);
      }),
      { seed: SEMILLA, numRuns: 20 },
    );
  });

  it('B161: un EMITIDO cuyo JSON dice otro estado, no trae estado o trae anulación, no se inserta', async () => {
    let correlativo = 2000;
    const variante = fc.record({
      json: fc.constantFrom<string | undefined>('EMITIDO', 'ANULADO', 'OTRO', undefined),
      anulacion: fc.constantFrom<unknown>(undefined, ANULACION, {}),
    }).filter((v) => !(v.json === 'EMITIDO' && v.anulacion === undefined));
    await fc.assert(
      fc.asyncProperty(variante, async (v) => {
        correlativo++;
        const numero = `000-001-01-${String(correlativo).padStart(8, '0')}`;
        const datos: Record<string, unknown> = { ...docs[0]!, numero, correlativo, estado: v.json };
        if (v.json === undefined) delete datos.estado;
        if (v.anulacion !== undefined) datos.anulacion = v.anulacion;
        expect(await insertar(numero, correlativo, 'EMITIDO', datos), JSON.stringify(v)).toBe(true);
      }),
      { seed: SEMILLA, numRuns: 30 },
    );
  });

  it('B162: pasar a ANULADO sin motivo, fecha y hora de la anulación en el JSON se rechaza', async () => {
    const incompleta = fc.constantFrom<unknown>(
      undefined, null, {}, 'anulado', { fecha: '2026-11-18', hora: '10:00' }, { motivo: '   ', fecha: '2026-11-18', hora: '10:00' },
      { motivo: 'Error', hora: '10:00' }, { motivo: 'Error', fecha: '2026-11-18' }, { motivo: 5, fecha: '2026-11-18', hora: '10:00' },
    );
    let i = 0;
    await fc.assert(
      fc.asyncProperty(incompleta, async (anulacion) => {
        const doc = docs[1 + (i++ % (docs.length - 1))]!;
        const datos: Record<string, unknown> = { ...doc, estado: 'ANULADO' };
        if (anulacion !== undefined) datos.anulacion = anulacion;
        const rechazada = await falla("UPDATE fhn_documentos SET estado = 'ANULADO', datos = $1 WHERE tenant = $2 AND numero = $3", [
          JSON.stringify(datos), TENANT, doc.numero,
        ]);
        expect(rechazada, JSON.stringify(anulacion)).toBe(true);
      }),
      { seed: SEMILLA, numRuns: 25 },
    );
  });

  it('control: una anulación con su constancia completa se acepta', async () => {
    const doc = docs[0]!;
    const datos = { ...doc, estado: 'ANULADO', anulacion: ANULACION };
    expect(await falla("UPDATE fhn_documentos SET estado = 'ANULADO', datos = $1 WHERE tenant = $2 AND numero = $3", [
      JSON.stringify(datos), TENANT, doc.numero,
    ])).toBe(false);
  });
});
