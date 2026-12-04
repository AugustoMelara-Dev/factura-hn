/**
 * Regresiones de 8cc7f8e en el adaptador SQLite: la base valida el historial y las transiciones fiscales aunque se
 * edite con SQL directo desde la conexión del almacén.
 * - B163: sin disparador BEFORE INSERT, se aceptaba un documento nuevo no EMITIDO, con estado distinto entre la
 *   columna y el JSON, o con `anulacion`.
 * - B164: el disparador de anulación no exigía estado ANULADO en el JSON ni la constancia (motivo, fecha, hora).
 * - B166: `UPDATE fhn_series SET identificador` eludía la regla de que la serie no retrocede.
 * - B167: con `recursive_triggers` apagado, `INSERT OR REPLACE` borraba documentos o series sin disparar los DELETE.
 * - B168: el esquema se aplicaba sin SAVEPOINT: un fallo a mitad dejaba el esquema parcial.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { emitir, registrarAutorizacion, type DocumentoFiscal } from 'factura-hn';
import { AlmacenSQLite } from '../../src';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
type Base = InstanceType<typeof DatabaseSync>;
const SEMILLA = 8778;
const carpeta = mkdtempSync(join(tmpdir(), 'fhn-reg-sqlite-'));
const abiertas = new Set<Base>();
afterAll(() => {
  for (const db of abiertas) if (db.isOpen) db.close();
  rmSync(carpeta, { recursive: true, force: true });
});
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
let n = 0;
async function preparar(): Promise<{ db: Base; doc: DocumentoFiscal }> {
  const db = new DatabaseSync(join(carpeta, `r${++n}.db`));
  abiertas.add(db);
  const almacen = new AlmacenSQLite(db);
  await registrarAutorizacion(almacen, {
    cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
    rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: '2027-06-30',
  } as Parameters<typeof registrarAutorizacion>[1]);
  const doc = await emitir(
    { emisor: EMISOR, lineas: [{ descripcion: 'Artículo', cantidad: '1', precioUnitario: '10.00' }] },
    { almacen, establecimiento: '000', puntoEmision: '001' },
  );
  return { db, doc };
}
const lanza = (f: () => unknown) => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};
const ANULACION = { motivo: 'Error de captura', fecha: '2026-11-18', hora: '10:00' };

describe('8cc7f8e: disparadores de SQLite', () => {
  it('B163: un documento nuevo que no está EMITIDO en la columna y en el JSON, o que trae anulación, no se inserta', async () => {
    const { db, doc } = await preparar();
    const variante = fc.record({
      columna: fc.constantFrom('EMITIDO', 'ANULADO'),
      json: fc.constantFrom<string | undefined>('EMITIDO', 'ANULADO', undefined, 'OTRO'),
      anulacion: fc.constantFrom<unknown>(undefined, ANULACION, null, {}),
    }).filter((v) => !(v.columna === 'EMITIDO' && v.json === 'EMITIDO' && v.anulacion === undefined));
    let correlativo = 1;
    fc.assert(
      fc.property(variante, (v) => {
        correlativo++;
        const numero = `000-001-01-${String(correlativo).padStart(8, '0')}`;
        const datos: Record<string, unknown> = { ...doc, numero, correlativo, estado: v.json };
        if (v.json === undefined) delete datos.estado;
        if (v.anulacion !== undefined) datos.anulacion = v.anulacion;
        const insertar = () =>
          db.prepare('INSERT INTO fhn_documentos (numero, identificador, correlativo, fecha_emision, estado, datos) VALUES (?, ?, ?, ?, ?, ?)')
            .run(numero, '000-001-01', correlativo, doc.fechaEmision, v.columna, JSON.stringify(datos));
        expect(lanza(insertar), JSON.stringify(v)).toBe(true);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B164: pasar a ANULADO exige estado ANULADO en el JSON y la constancia completa (motivo, fecha y hora)', async () => {
    const { db, doc } = await preparar();
    const constancia = fc.record(
      { motivo: fc.constantFrom<unknown>('Error de captura', '', '   ', 5, null), fecha: fc.constantFrom<unknown>('2026-11-18', 7, null), hora: fc.constantFrom<unknown>('10:00', null) },
      { requiredKeys: [] },
    );
    const variante = fc.record({ json: fc.constantFrom<string | undefined>('ANULADO', 'EMITIDO', undefined), anulacion: fc.option(constancia, { nil: undefined }) })
      .filter((v) => {
        const a = v.anulacion as Record<string, unknown> | undefined;
        const completa = a !== undefined && typeof a.motivo === 'string' && a.motivo.trim() !== '' && typeof a.fecha === 'string' && typeof a.hora === 'string';
        return !(v.json === 'ANULADO' && completa);
      });
    fc.assert(
      fc.property(variante, (v) => {
        const datos: Record<string, unknown> = { ...doc, estado: v.json };
        if (v.json === undefined) delete datos.estado;
        if (v.anulacion !== undefined) datos.anulacion = v.anulacion;
        const anular = () => db.prepare("UPDATE fhn_documentos SET estado = 'ANULADO', datos = ? WHERE numero = ?").run(JSON.stringify(datos), doc.numero);
        expect(lanza(anular), JSON.stringify(v)).toBe(true);
      }),
      { seed: SEMILLA, numRuns: 200 },
    );
    // Control: con la constancia completa la anulación sí pasa.
    db.prepare("UPDATE fhn_documentos SET estado = 'ANULADO', datos = ? WHERE numero = ?").run(JSON.stringify({ ...doc, estado: 'ANULADO', anulacion: ANULACION }), doc.numero);
  });

  it('B166: el identificador de una serie no se cambia con UPDATE', async () => {
    const { db } = await preparar();
    const identificador = fc.tuple(fc.integer({ min: 0, max: 999 }), fc.integer({ min: 0, max: 999 }), fc.constantFrom('01', '06', '07'))
      .map(([e, p, t]) => `${String(e).padStart(3, '0')}-${String(p).padStart(3, '0')}-${t}`)
      .filter((id) => id !== '000-001-01');
    fc.assert(
      fc.property(identificador, (id) => {
        expect(lanza(() => db.prepare("UPDATE fhn_series SET identificador = ? WHERE identificador = '000-001-01'").run(id)), id).toBe(true);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B167: INSERT OR REPLACE no reemplaza (borra) documentos ni series', async () => {
    const { db } = await preparar();
    fc.assert(
      fc.property(fc.constantFrom('fhn_documentos', 'fhn_series'), (tabla) => {
        const antes = db.prepare(`SELECT * FROM ${tabla}`).all();
        expect(lanza(() => db.exec(`INSERT OR REPLACE INTO ${tabla} SELECT * FROM ${tabla}`)), tabla).toBe(true);
        expect(db.prepare(`SELECT * FROM ${tabla}`).all()).toEqual(antes);
      }),
      { seed: SEMILLA, numRuns: 10 },
    );
  });

  it('B168: si el esquema falla a mitad, no queda aplicado a medias', () => {
    // Una tabla previa con el nombre de una del esquema pero sin sus columnas hace fallar un índice.
    const previa = fc.constantFrom('fhn_eventos', 'fhn_documentos');
    fc.assert(
      fc.property(previa, (tabla) => {
        const db = new DatabaseSync(':memory:');
        abiertas.add(db);
        db.exec(`CREATE TABLE ${tabla} (id INTEGER PRIMARY KEY)`);
        expect(lanza(() => new AlmacenSQLite(db))).toBe(true);
        const tablas = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
        expect(tablas, tabla).toEqual([tabla]);
        db.close();
      }),
      { seed: SEMILLA, numRuns: 10 },
    );
  });
});
