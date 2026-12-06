/**
 * Regresión de 7eec3b6 en el adaptador Postgres (Art. 53 num. 2):
 * - B12: una autorización registrada se podía editar con UPDATE (rango o fecha límite), y al anular un documento se
 *   podía cambiar su contenido en el mismo UPDATE.
 *
 * Requiere FHN_PG_URL; el archivo usa su propio esquema.
 */
import fc from 'fast-check';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emitir, registrarAutorizacion, type DocumentoFiscal } from 'factura-hn';
import { AlmacenPostgres } from '../../src';

const URL_PG = process.env.FHN_PG_URL;
const ESQUEMA = 'reg_7eec3b6';
const SEMILLA = 7633;
const TENANT = 'reg-7eec3b6';
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const ANULACION = { motivo: 'Error de captura', fecha: '2026-11-18', hora: '10:00' };

describe.skipIf(!URL_PG)('7eec3b6: autorizaciones inmutables y anulación sin cambiar el contenido (Postgres)', () => {
  let pool: pg.Pool;
  const docs: DocumentoFiscal[] = [];
  const falla = async (sql: string, parametros: unknown[]) => {
    try {
      await pool.query(sql, parametros);
      return false;
    } catch {
      return true;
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
        { emisor: EMISOR, cliente: { nombre: 'Cliente de Prueba', rtn: '99990000000002' }, lineas: [{ descripcion: 'Artículo', cantidad: '2', precioUnitario: '10.00' }] },
        { almacen, establecimiento: '000', puntoEmision: '001' },
      ));
    }
  });
  afterAll(async () => {
    await pool?.end();
  });

  it('B12: ningún UPDATE sobre una autorización registrada se acepta (rango, fecha límite o datos)', async () => {
    const cambio = fc.oneof(
      fc.integer({ min: 1, max: 10_000_000 }).map((v) => ['UPDATE fhn_autorizaciones SET rango_final = $1', v] as const),
      fc.integer({ min: 0, max: 10_000 }).map((v) => ['UPDATE fhn_autorizaciones SET rango_inicial = $1', v] as const),
      fc.date({ min: new Date('2026-01-01'), max: new Date('2099-12-31'), noInvalidDate: true })
        .map((d) => ["UPDATE fhn_autorizaciones SET datos = jsonb_set(datos::jsonb, '{fechaLimiteEmision}', to_jsonb($1::text))::json", d.toISOString().slice(0, 10)] as const),
    );
    await fc.assert(
      fc.asyncProperty(cambio, async ([sql, valor]) => {
        const antes = (await pool.query('SELECT rango_inicial, rango_final, datos::text AS datos FROM fhn_autorizaciones')).rows;
        expect(await falla(sql, [valor]), `${sql} ← ${valor}`).toBe(true);
        expect((await pool.query('SELECT rango_inicial, rango_final, datos::text AS datos FROM fhn_autorizaciones')).rows).toEqual(antes);
      }),
      { seed: SEMILLA, numRuns: 30 },
    );
  });

  it('B12: al anular, un UPDATE que además cambia el contenido del documento se rechaza', async () => {
    const alteracion = fc.oneof(
      fc.string({ minLength: 1, maxLength: 20 }).map((s) => (d: DocumentoFiscal) => ({ ...d, cliente: { ...d.cliente, nombre: `Otro ${s}` } })),
      fc.integer({ min: 1, max: 1_000_000 }).map((v) => (d: DocumentoFiscal) => ({ ...d, totales: { ...d.totales, total: `${v}.00` } })),
      fc.string({ minLength: 1, maxLength: 20 }).map((s) => (d: DocumentoFiscal) => ({ ...d, lineas: d.lineas.map((l) => ({ ...l, descripcion: `Cambiado ${s}` })) })),
    );
    let i = 0;
    await fc.assert(
      fc.asyncProperty(alteracion, async (alterar) => {
        const doc = docs[1 + (i++ % (docs.length - 1))]!;
        const alterado = { ...alterar(doc), estado: 'ANULADO', anulacion: ANULACION };
        const rechazada = await falla("UPDATE fhn_documentos SET estado = 'ANULADO', datos = $1 WHERE tenant = $2 AND numero = $3", [
          JSON.stringify(alterado), TENANT, doc.numero,
        ]);
        expect(rechazada, doc.numero).toBe(true);
      }),
      { seed: SEMILLA, numRuns: 25 },
    );
  });

  it('control: anular sin tocar el contenido sigue aceptándose', async () => {
    const doc = docs[0]!;
    const legitimo = { ...doc, estado: 'ANULADO', anulacion: ANULACION };
    expect(await falla("UPDATE fhn_documentos SET estado = 'ANULADO', datos = $1 WHERE tenant = $2 AND numero = $3", [
      JSON.stringify(legitimo), TENANT, doc.numero,
    ])).toBe(false);
  });
});
