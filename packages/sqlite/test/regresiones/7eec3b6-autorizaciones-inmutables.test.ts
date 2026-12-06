/**
 * Regresión de 7eec3b6 en el adaptador SQLite (Art. 53 num. 2):
 * - B12: una autorización registrada se podía editar con UPDATE (rango o fecha límite), y al anular un documento
 *   se podía cambiar su contenido (cliente, montos, líneas) en el mismo UPDATE.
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
const SEMILLA = 7633;
const carpeta = mkdtempSync(join(tmpdir(), 'fhn-reg-sqlite-aut-'));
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
async function preparar(documentos: number): Promise<{ db: Base; docs: DocumentoFiscal[] }> {
  const db = new DatabaseSync(join(carpeta, `a${++n}.db`));
  abiertas.add(db);
  const almacen = new AlmacenSQLite(db);
  await registrarAutorizacion(almacen, {
    cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
    rangoInicial: 1, rangoFinal: 500, fechaLimiteEmision: '2027-06-30',
  } as Parameters<typeof registrarAutorizacion>[1]);
  const docs: DocumentoFiscal[] = [];
  for (let i = 0; i < documentos; i++) {
    docs.push(await emitir(
      { emisor: EMISOR, cliente: { nombre: 'Cliente de Prueba', rtn: '99990000000002' }, lineas: [{ descripcion: 'Artículo', cantidad: '2', precioUnitario: '10.00' }] },
      { almacen, establecimiento: '000', puntoEmision: '001' },
    ));
  }
  return { db, docs };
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

describe('7eec3b6: autorizaciones inmutables y anulación sin cambiar el contenido (SQLite)', () => {
  it('B12: ningún UPDATE sobre una autorización registrada se acepta (rango, fecha límite o datos)', async () => {
    const { db } = await preparar(0);
    const cambio = fc.oneof(
      fc.integer({ min: 1, max: 10_000_000 }).map((v) => ['UPDATE fhn_autorizaciones SET rango_final = ?', v] as const),
      fc.integer({ min: 0, max: 10_000 }).map((v) => ['UPDATE fhn_autorizaciones SET rango_inicial = ?', v] as const),
      fc.date({ min: new Date('2026-01-01'), max: new Date('2099-12-31'), noInvalidDate: true })
        .map((d) => ["UPDATE fhn_autorizaciones SET datos = json_set(datos, '$.fechaLimiteEmision', ?)", d.toISOString().slice(0, 10)] as const),
      fc.integer({ min: 1, max: 10_000_000 }).map((v) => ["UPDATE fhn_autorizaciones SET datos = json_set(datos, '$.rangoFinal', ?)", v] as const),
    );
    fc.assert(
      fc.property(cambio, ([sql, valor]) => {
        const antes = db.prepare('SELECT rango_inicial, rango_final, datos FROM fhn_autorizaciones').all();
        expect(lanza(() => db.prepare(sql).run(valor)), `${sql} ← ${valor}`).toBe(true);
        expect(db.prepare('SELECT rango_inicial, rango_final, datos FROM fhn_autorizaciones').all()).toEqual(antes);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B12: al anular, un UPDATE que además cambia el contenido del documento se rechaza', async () => {
    const { db, docs } = await preparar(40);
    const alteracion = fc.oneof(
      fc.string({ minLength: 1, maxLength: 20 }).map((s) => (d: DocumentoFiscal) => ({ ...d, cliente: { ...d.cliente, nombre: `Otro ${s}` } })),
      fc.integer({ min: 1, max: 1_000_000 }).map((v) => (d: DocumentoFiscal) => ({ ...d, totales: { ...d.totales, total: `${v}.00` } })),
      fc.string({ minLength: 1, maxLength: 20 }).map((s) => (d: DocumentoFiscal) => ({ ...d, lineas: d.lineas.map((l) => ({ ...l, descripcion: `Cambiado ${s}` })) })),
      fc.constant((d: DocumentoFiscal) => ({ ...d, cai: 'DEMO00-NO-VALIDO-0000-0000-0000-99' })),
    );
    let i = 0;
    fc.assert(
      fc.property(alteracion, (alterar) => {
        const doc = docs[i++ % docs.length]!;
        const fila = db.prepare('SELECT estado FROM fhn_documentos WHERE numero = ?').get(doc.numero) as { estado: string };
        if (fila.estado !== 'EMITIDO') return;
        const alterado = { ...alterar(doc), estado: 'ANULADO', anulacion: ANULACION };
        const actualizar = () =>
          db.prepare("UPDATE fhn_documentos SET estado = 'ANULADO', datos = ? WHERE numero = ?").run(JSON.stringify(alterado), doc.numero);
        expect(lanza(actualizar), doc.numero).toBe(true);
      }),
      { seed: SEMILLA, numRuns: 40 },
    );
  });

  it('control: anular sin tocar el contenido sigue aceptándose', async () => {
    const { db, docs } = await preparar(1);
    const doc = docs[0]!;
    const legitimo = { ...doc, estado: 'ANULADO', anulacion: ANULACION };
    db.prepare("UPDATE fhn_documentos SET estado = 'ANULADO', datos = ? WHERE numero = ?").run(JSON.stringify(legitimo), doc.numero);
    expect((db.prepare('SELECT estado FROM fhn_documentos WHERE numero = ?').get(doc.numero) as { estado: string }).estado).toBe('ANULADO');
  });
});
