/**
 * @factura-hn/sqlite — `AlmacenFiscal` sobre SQLite, para el POS fuera de línea o la instalación local
 * en el negocio.
 *
 * Funciona con cualquier driver síncrono con `exec` y `prepare().run/get/all`: `better-sqlite3` o
 * `node:sqlite` (`DatabaseSync`, Node ≥ 22.13 sin bandera experimental). El adaptador no instala ni elige el driver.
 *
 * Garantías:
 * - Cada transacción abre con `BEGIN IMMEDIATE` (bloqueo de escritura desde el inicio), así que dos
 *   cajas, en el mismo proceso o en procesos distintos, se serializan y no repiten correlativos.
 *   Si la base está ocupada, espera de forma asíncrona y reintenta, sin bloquear el hilo.
 * - Los disparadores protegen de cambios accidentales: los documentos no se borran, solo pasan
 *   de EMITIDO a ANULADO, y la serie no retrocede. El acceso directo a SQLite es de confianza.
 *
 * @example
 * import Database from 'better-sqlite3';
 * import { AlmacenSQLite } from '@factura-hn/sqlite';
 * const almacen = new AlmacenSQLite(new Database('fiscal.db'));
 */
import { identificadorDe, identificadorDeNumero } from 'factura-hn';
import type {
  AlmacenFiscal,
  AutorizacionCAI,
  DocumentoFiscal,
  EstadoSerie,
  EventoAuditoria,
  FiltroDocumentos,
  FiltroEventos,
  TransaccionFiscal,
} from 'factura-hn';

export interface SentenciaSQLite {
  run(...parametros: unknown[]): unknown;
  get(...parametros: unknown[]): unknown;
  all(...parametros: unknown[]): unknown[];
}

/** Lo mínimo que el adaptador necesita del driver. `better-sqlite3` y `node:sqlite` lo cumplen. */
export interface BaseSQLite {
  exec(sql: string): unknown;
  prepare(sql: string): SentenciaSQLite;
}

export interface OpcionesAlmacenSQLite {
  /** Pone la base en modo WAL (recomendado para varias cajas). Por defecto true. */
  wal?: boolean;
  /** Milisegundos máximos esperando a que otra caja libere la base. Por defecto 10 000. */
  esperaMaxima?: number;
}

/** Versión del esquema creado por `ESQUEMA_SQLITE`. */
export const VERSION_ESQUEMA_SQLITE = 4;

/** Esquema idempotente. El almacén lo aplica de forma atómica; si lo aplicas manualmente, usa una transacción. */
export const ESQUEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS fhn_series (
  identificador TEXT PRIMARY KEY,
  ultimo INTEGER,
  ultima_fecha TEXT
);
CREATE TABLE IF NOT EXISTS fhn_autorizaciones (
  identificador TEXT NOT NULL,
  cai TEXT NOT NULL,
  rango_inicial INTEGER NOT NULL,
  rango_final INTEGER NOT NULL,
  datos TEXT NOT NULL,
  registrada TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (identificador, cai)
);
CREATE TABLE IF NOT EXISTS fhn_documentos (
  numero TEXT PRIMARY KEY,
  identificador TEXT NOT NULL,
  correlativo INTEGER NOT NULL,
  fecha_emision TEXT NOT NULL,
  estado TEXT NOT NULL CHECK (estado IN ('EMITIDO', 'ANULADO')),
  datos TEXT NOT NULL,
  UNIQUE (identificador, correlativo)
);
CREATE INDEX IF NOT EXISTS fhn_documentos_fecha ON fhn_documentos (fecha_emision, numero);
CREATE INDEX IF NOT EXISTS fhn_documentos_referencia ON fhn_documentos (json_extract(datos, '$.referencia.numero'));
-- v4: último documento válido de una serie (al anular) sin recorrer la serie entera.
CREATE INDEX IF NOT EXISTS fhn_documentos_serie_emitidos ON fhn_documentos (identificador, fecha_emision) WHERE estado = 'EMITIDO';
-- Bitácora de auditoría: solo inserción.
CREATE TABLE IF NOT EXISTS fhn_eventos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tipo TEXT NOT NULL,
  identificador TEXT,
  numero TEXT,
  instante TEXT NOT NULL,
  datos TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fhn_eventos_identificador ON fhn_eventos (identificador, id);

-- Reglamento Art. 41: los documentos no se borran; uno emitido solo puede pasar a ANULADO.
CREATE TRIGGER IF NOT EXISTS fhn_documentos_sin_borrar BEFORE DELETE ON fhn_documentos
BEGIN SELECT RAISE(ABORT, 'factura-hn: los documentos fiscales no se borran (Art. 41)'); END;
CREATE TRIGGER IF NOT EXISTS fhn_documentos_solo_emitir BEFORE INSERT ON fhn_documentos
WHEN NEW.estado IS NOT 'EMITIDO' OR json_extract(NEW.datos, '$.estado') IS NOT 'EMITIDO'
  OR json_type(NEW.datos, '$.anulacion') IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'factura-hn: un documento nuevo debe estar emitido (Art. 41)'); END;
-- Al anular, el contenido del documento no cambia: solo «estado» y «anulacion» (Art. 41; Art. 53 num. 2).
DROP TRIGGER IF EXISTS fhn_documentos_solo_anular;
CREATE TRIGGER fhn_documentos_solo_anular BEFORE UPDATE ON fhn_documentos
WHEN (OLD.estado = 'EMITIDO' AND NEW.estado = 'ANULADO' AND NEW.numero = OLD.numero
  AND NEW.identificador = OLD.identificador AND NEW.correlativo = OLD.correlativo
  AND NEW.fecha_emision = OLD.fecha_emision
  AND json_extract(NEW.datos, '$.estado') IS 'ANULADO'
  AND json_type(NEW.datos, '$.anulacion') IS 'object'
  AND json_type(NEW.datos, '$.anulacion.motivo') IS 'text'
  AND length(trim(json_extract(NEW.datos, '$.anulacion.motivo'))) > 0
  AND json_type(NEW.datos, '$.anulacion.fecha') IS 'text'
  AND json_type(NEW.datos, '$.anulacion.hora') IS 'text'
  AND json_remove(NEW.datos, '$.estado', '$.anulacion') IS json_remove(OLD.datos, '$.estado', '$.anulacion')) IS NOT 1
BEGIN SELECT RAISE(ABORT, 'factura-hn: un documento emitido solo puede anularse (Art. 41)'); END;
-- Un número consumido no se reutiliza: la serie nunca retrocede (la unicidad de fhn_documentos impide
-- repetir). ultima_fecha sí puede bajar al anular un documento con fecha errónea.
DROP TRIGGER IF EXISTS fhn_series_solo_avanza;
CREATE TRIGGER fhn_series_solo_avanza BEFORE UPDATE ON fhn_series
WHEN OLD.ultimo IS NOT NULL AND (NEW.ultimo IS NULL OR NEW.ultimo < OLD.ultimo)
BEGIN SELECT RAISE(ABORT, 'factura-hn: la serie de correlativos no retrocede'); END;
CREATE TRIGGER IF NOT EXISTS fhn_series_sin_renombrar BEFORE UPDATE ON fhn_series
WHEN NEW.identificador IS NOT OLD.identificador
BEGIN SELECT RAISE(ABORT, 'factura-hn: el identificador de la serie no se modifica'); END;
CREATE TRIGGER IF NOT EXISTS fhn_series_sin_borrar BEFORE DELETE ON fhn_series
BEGIN SELECT RAISE(ABORT, 'factura-hn: las series no se borran'); END;
CREATE TRIGGER IF NOT EXISTS fhn_eventos_sin_borrar BEFORE DELETE ON fhn_eventos
BEGIN SELECT RAISE(ABORT, 'factura-hn: la bitácora no se modifica'); END;
CREATE TRIGGER IF NOT EXISTS fhn_eventos_sin_editar BEFORE UPDATE ON fhn_eventos
BEGIN SELECT RAISE(ABORT, 'factura-hn: la bitácora no se modifica'); END;
CREATE TRIGGER IF NOT EXISTS fhn_autorizaciones_sin_borrar BEFORE DELETE ON fhn_autorizaciones
BEGIN SELECT RAISE(ABORT, 'factura-hn: las autorizaciones registradas no se borran'); END;
-- Art. 53 num. 2 y Art. 62: una autorización registrada no se edita (rango ni fecha límite).
CREATE TRIGGER IF NOT EXISTS fhn_autorizaciones_sin_editar BEFORE UPDATE ON fhn_autorizaciones
BEGIN SELECT RAISE(ABORT, 'factura-hn: las autorizaciones registradas no se modifican'); END;
`;

const esOcupada = (e: unknown): boolean => {
  const err = e as { code?: unknown; errcode?: unknown; message?: unknown };
  return err?.code === 'SQLITE_BUSY' || err?.errcode === 5 || /database is locked|SQLITE_BUSY/i.test(String(err?.message));
};
const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface FilaDatos {
  datos: string;
}
interface FilaSerie {
  ultimo: number | null;
  ultima_fecha: string | null;
}

export class AlmacenSQLite implements AlmacenFiscal {
  private cola: Promise<unknown> = Promise.resolve();
  private readonly esperaMaxima: number;
  private readonly wal: boolean;
  /** Se resuelve cuando el esquema está aplicado. Cada transacción la espera antes de empezar. */
  private apertura: Promise<void> = Promise.resolve();
  /** Sentencias preparadas una vez por conexión y reutilizadas (SQLite las vuelve a preparar si cambia el esquema). */
  private readonly sentencias = new Map<string, SentenciaSQLite>();

  constructor(
    private readonly db: BaseSQLite,
    opciones: OpcionesAlmacenSQLite = {},
  ) {
    this.esperaMaxima = opciones.esperaMaxima ?? 10_000;
    this.wal = opciones.wal ?? true;
    // La espera la hace el adaptador de forma asíncrona; una espera síncrona del driver bloquearía el hilo
    // y a la otra caja del mismo proceso que tiene el bloqueo.
    db.exec('PRAGMA busy_timeout = 0');
    try {
      this.aplicarEsquema();
    } catch (e) {
      if (!esOcupada(e)) throw e;
      // Otra caja tiene la base ocupada: el esquema se aplica en cuanto se libere (hasta `esperaMaxima`), y las
      // transacciones esperan a que termine. Así abrir el almacén no falla mientras otra caja emite.
      this.apertura = this.aplicarEsquemaConEspera();
      this.apertura.catch(() => undefined); // el error lo recibe la primera transacción
    }
  }

  /** Modo WAL y esquema, en una transacción: o queda todo aplicado o nada. */
  private aplicarEsquema(): void {
    if (this.wal) this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    // SQLite solo ejecuta los disparadores DELETE de un REPLACE si la conexión los habilita.
    this.db.exec('PRAGMA recursive_triggers = ON');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(ESQUEMA_SQLITE);
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // No había transacción que revertir.
      }
      throw e;
    }
  }

  private async aplicarEsquemaConEspera(): Promise<void> {
    const limite = Date.now() + this.esperaMaxima;
    for (let intento = 0; ; intento++) {
      await pausa(Math.min(50, 1 + intento) + Math.random() * 3);
      try {
        this.aplicarEsquema();
        return;
      } catch (e) {
        if (!esOcupada(e) || Date.now() > limite) throw e;
      }
    }
  }

  /** Una conexión ejecuta una transacción a la vez; las demás esperan su turno. */
  transaccion<T>(fn: (tx: TransaccionFiscal) => Promise<T>): Promise<T> {
    const ejecutar = () => this.ejecutar(fn);
    const resultado = this.cola.then(ejecutar, ejecutar);
    this.cola = resultado.catch(() => undefined);
    return resultado;
  }

  private async ejecutar<T>(fn: (tx: TransaccionFiscal) => Promise<T>): Promise<T> {
    await this.apertura;
    const limite = Date.now() + this.esperaMaxima;
    for (let intento = 0; ; intento++) {
      try {
        this.db.exec('BEGIN IMMEDIATE');
        break;
      } catch (e) {
        if (!esOcupada(e) || Date.now() > limite) throw e;
        await pausa(Math.min(50, 1 + intento) + Math.random() * 3);
      }
    }
    try {
      const resultado = await fn(this.tx());
      this.db.exec('COMMIT');
      return resultado;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // La transacción ya estaba revertida por el propio SQLite.
      }
      throw e;
    }
  }

  private tx(): TransaccionFiscal {
    const db = {
      prepare: (sql: string): SentenciaSQLite => {
        let s = this.sentencias.get(sql);
        if (!s) this.sentencias.set(sql, (s = this.db.prepare(sql)));
        return s;
      },
    };
    return {
      async bloquearSerie(id: string): Promise<EstadoSerie> {
        db.prepare('INSERT OR IGNORE INTO fhn_series (identificador, ultimo, ultima_fecha) VALUES (?, NULL, NULL)').run(id);
        const fila = db.prepare('SELECT ultimo, ultima_fecha FROM fhn_series WHERE identificador = ?').get(id) as FilaSerie;
        return { ultimo: fila.ultimo ?? null, ultimaFecha: fila.ultima_fecha ?? null };
      },
      async autorizaciones(id: string): Promise<AutorizacionCAI[]> {
        const filas = db
          .prepare('SELECT datos FROM fhn_autorizaciones WHERE identificador = ? ORDER BY rango_inicial')
          .all(id) as FilaDatos[];
        return filas.map((f) => JSON.parse(f.datos) as AutorizacionCAI);
      },
      async guardarAutorizacion(a: AutorizacionCAI): Promise<void> {
        const id = identificadorDe(a);
        db.prepare('INSERT INTO fhn_autorizaciones (identificador, cai, rango_inicial, rango_final, datos) VALUES (?, ?, ?, ?, ?)')
          .run(id, a.cai, a.rangoInicial, a.rangoFinal, JSON.stringify(a));
      },
      async guardarDocumento(doc: DocumentoFiscal): Promise<void> {
        const id = identificadorDeNumero(doc.numero);
        db.prepare('INSERT INTO fhn_documentos (numero, identificador, correlativo, fecha_emision, estado, datos) VALUES (?, ?, ?, ?, ?, ?)')
          .run(doc.numero, id, doc.correlativo, doc.fechaEmision, doc.estado, JSON.stringify(doc));
        db.prepare(
          `INSERT INTO fhn_series (identificador, ultimo, ultima_fecha) VALUES (?, ?, ?)
           ON CONFLICT (identificador) DO UPDATE SET ultimo = excluded.ultimo, ultima_fecha = excluded.ultima_fecha`,
        ).run(id, doc.correlativo, doc.fechaEmision);
      },
      async guardarAnulacion(doc: DocumentoFiscal): Promise<void> {
        const r = db
          .prepare('UPDATE fhn_documentos SET estado = ?, datos = ? WHERE numero = ?')
          .run(doc.estado, JSON.stringify(doc), doc.numero) as { changes: number | bigint };
        if (Number(r.changes) !== 1) throw new Error(`No existe el documento ${doc.numero}`);
        // La referencia cronológica es el último documento válido (Art. 43).
        db.prepare(
          `UPDATE fhn_series SET ultima_fecha = (
             SELECT fecha_emision FROM fhn_documentos WHERE identificador = ? AND estado = 'EMITIDO'
              ORDER BY fecha_emision DESC LIMIT 1)
           WHERE identificador = ?`,
        ).run(identificadorDeNumero(doc.numero), identificadorDeNumero(doc.numero));
      },
      async buscarDocumento(numero: string): Promise<DocumentoFiscal | null> {
        const fila = db.prepare('SELECT datos FROM fhn_documentos WHERE numero = ?').get(numero) as FilaDatos | undefined;
        return fila ? (JSON.parse(fila.datos) as DocumentoFiscal) : null;
      },
      async documentos(filtro: FiltroDocumentos = {}): Promise<DocumentoFiscal[]> {
        const condiciones: string[] = [];
        const parametros: string[] = [];
        if (filtro.desde) (condiciones.push('fecha_emision >= ?'), parametros.push(filtro.desde));
        if (filtro.hasta) (condiciones.push('fecha_emision <= ?'), parametros.push(filtro.hasta));
        if (filtro.identificador) (condiciones.push('identificador = ?'), parametros.push(filtro.identificador));
        if (filtro.tipoDocumento) (condiciones.push("json_extract(datos, '$.tipoDocumento') = ?"), parametros.push(filtro.tipoDocumento));
        if (filtro.referencia) (condiciones.push("json_extract(datos, '$.referencia.numero') = ?"), parametros.push(filtro.referencia));
        const donde = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
        const filas = db.prepare(`SELECT datos FROM fhn_documentos ${donde} ORDER BY numero`).all(...parametros) as FilaDatos[];
        return filas.map((f) => JSON.parse(f.datos) as DocumentoFiscal);
      },
      async registrarEvento(e: EventoAuditoria): Promise<void> {
        db.prepare('INSERT INTO fhn_eventos (tipo, identificador, numero, instante, datos) VALUES (?, ?, ?, ?, ?)')
          .run(e.tipo, e.identificador ?? null, e.numero ?? null, e.instante, JSON.stringify(e));
      },
      async eventos(filtro: FiltroEventos = {}): Promise<EventoAuditoria[]> {
        const condiciones: string[] = [];
        const parametros: string[] = [];
        if (filtro.identificador) (condiciones.push('identificador = ?'), parametros.push(filtro.identificador));
        if (filtro.tipo) (condiciones.push('tipo = ?'), parametros.push(filtro.tipo));
        const donde = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
        const filas = db.prepare(`SELECT datos FROM fhn_eventos ${donde} ORDER BY id`).all(...parametros) as FilaDatos[];
        return filas.map((f) => JSON.parse(f.datos) as EventoAuditoria);
      },
    };
  }
}
