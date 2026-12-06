import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { emitir, registrarAutorizacion, type AlmacenFiscal } from 'factura-hn';
import { DATOS_CONTRATO as D, ejecutarContratoAlmacen } from 'factura-hn/pruebas';
import { AlmacenSQLite } from '../src';

// node:sqlite se carga con require para que el empaquetador de las pruebas no intente resolverlo.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const carpeta = mkdtempSync(join(tmpdir(), 'fhn-sqlite-'));
const abiertas = new Set<InstanceType<typeof DatabaseSync>>();
afterAll(() => {
  for (const db of abiertas) if (db.isOpen) db.close();
  rmSync(carpeta, { recursive: true, force: true });
});

let n = 0;
const rutas = new WeakMap<AlmacenFiscal, string>();
const conexiones = new WeakMap<AlmacenFiscal, InstanceType<typeof DatabaseSync>>();
const abrir = (ruta: string) => {
  const db = new DatabaseSync(ruta);
  abiertas.add(db);
  const almacen = new AlmacenSQLite(db);
  rutas.set(almacen, ruta);
  conexiones.set(almacen, db);
  return almacen;
};

ejecutarContratoAlmacen({ describe, it }, {
  nombre: 'SQLite (node:sqlite, archivo en WAL)',
  crear: async () => abrir(join(carpeta, `p${++n}.db`)),
  // Otra caja = otra conexión al mismo archivo.
  otraConexion: async (a) => abrir(rutas.get(a)!),
  cerrar: async (a) => conexiones.get(a)?.close(),
});

it('revierte el esquema si falla una migración y permite reintentar', () => {
  const db = new DatabaseSync(':memory:');
  abiertas.add(db);
  db.exec('CREATE TABLE fhn_eventos (id INTEGER PRIMARY KEY)');
  expect(() => new AlmacenSQLite(db)).toThrow(/identificador/);
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([{ name: 'fhn_eventos' }]);
  db.exec('DROP TABLE fhn_eventos');
  expect(() => new AlmacenSQLite(db)).not.toThrow();
});

describe('disparadores contra cambios accidentales', () => {
  const preparar = async () => {
    const a = abrir(join(carpeta, `m${++n}.db`));
    await registrarAutorizacion(a, D.autorizacion('CAI-A', 1, 100));
    const doc = await emitir(D.entrada(), { almacen: a, establecimiento: '000', puntoEmision: '001', opciones: { reloj: D.reloj } });
    return { db: conexiones.get(a)!, doc };
  };

  it('no se puede borrar un documento (Art. 41)', async () => {
    const { db, doc } = await preparar();
    expect(() => db.prepare('DELETE FROM fhn_documentos WHERE numero = ?').run(doc.numero)).toThrow(/no se borran/);
  });

  it('un documento anulado no vuelve a EMITIDO y un emitido no cambia de número', async () => {
    const { db, doc } = await preparar();
    expect(() => db.prepare("UPDATE fhn_documentos SET correlativo = 9 WHERE numero = ?").run(doc.numero)).toThrow(/solo puede anularse/);
    expect(() => db.prepare("UPDATE fhn_documentos SET estado = 'ANULADO' WHERE numero = ?").run(doc.numero)).toThrow(/solo puede anularse/);
    const actualizar = db.prepare("UPDATE fhn_documentos SET estado = 'ANULADO', datos = ? WHERE numero = ?");
    expect(() => actualizar.run(JSON.stringify({ ...doc, estado: 'ANULADO' }), doc.numero)).toThrow(/solo puede anularse/);
    const anulacion = { motivo: 'Error de captura', fecha: '2026-11-18', hora: '10:00' };
    actualizar.run(JSON.stringify({ ...doc, estado: 'ANULADO', anulacion }), doc.numero);
    expect(() => db.prepare("UPDATE fhn_documentos SET estado = 'EMITIDO' WHERE numero = ?").run(doc.numero)).toThrow(/solo puede anularse/);
  });

  it('rechaza insertar un documento con estados distintos en la columna y el JSON', async () => {
    const { db, doc } = await preparar();
    const insertar = db.prepare(
      "INSERT INTO fhn_documentos SELECT ?, identificador, correlativo + 1, fecha_emision, estado, json_remove(datos, '$.estado') FROM fhn_documentos WHERE numero = ?",
    );
    expect(() => insertar.run('000-001-01-00000002', doc.numero)).toThrow(/debe estar emitido/);
  });

  it('la serie no retrocede ni repite', async () => {
    const { db } = await preparar();
    expect(() => db.prepare("UPDATE fhn_series SET ultimo = 0 WHERE identificador = '000-001-01'").run()).toThrow(/no retrocede/);
    expect(() => db.prepare("UPDATE fhn_series SET identificador = '000-002-01'").run()).toThrow(/no se modifica/);
  });

  it('los disparadores de borrado también cubren REPLACE en la conexión del almacén', async () => {
    const { db } = await preparar();
    expect(() => db.exec('INSERT OR REPLACE INTO fhn_documentos SELECT * FROM fhn_documentos')).toThrow(/no se borran/);
    expect(() => db.exec('INSERT OR REPLACE INTO fhn_series SELECT * FROM fhn_series')).toThrow(/no se borran/);
  });

  it('Art. 53 num. 2: una autorización no se edita y al anular el contenido del documento no cambia', async () => {
    const { db, doc } = await preparar();
    expect(() => db.prepare("UPDATE fhn_autorizaciones SET rango_final = 999999").run()).toThrow(/no se modifican/);
    expect(() => db.prepare("UPDATE fhn_autorizaciones SET datos = json_set(datos, '$.fechaLimiteEmision', '2099-12-31')").run()).toThrow(/no se modifican/);
    const alterado = { ...doc, estado: 'ANULADO', totales: { ...doc.totales, total: 1 } };
    expect(() => db.prepare("UPDATE fhn_documentos SET estado = 'ANULADO', datos = ? WHERE numero = ?").run(JSON.stringify(alterado), doc.numero)).toThrow(/solo puede anularse/);
    const legitimo = { ...doc, estado: 'ANULADO', anulacion: { motivo: 'x', fecha: '2026-11-18', hora: '10:00' } };
    db.prepare("UPDATE fhn_documentos SET estado = 'ANULADO', datos = ? WHERE numero = ?").run(JSON.stringify(legitimo), doc.numero);
  });

  it('las autorizaciones y las series no se borran; la bitácora no se modifica', async () => {
    const { db } = await preparar();
    expect(() => db.prepare('DELETE FROM fhn_autorizaciones').run()).toThrow(/no se borran/);
    expect(() => db.prepare('DELETE FROM fhn_series').run()).toThrow(/no se borran/);
    expect(() => db.prepare('DELETE FROM fhn_eventos').run()).toThrow(/bitácora/);
    expect(() => db.prepare("UPDATE fhn_eventos SET tipo = 'X'").run()).toThrow(/bitácora/);
  });
});
