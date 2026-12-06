/**
 * Dos formas de llegar a los datos fiscales, con las mismas herramientas MCP:
 * - `BackendApi`: la API REST de factura-hn (local o alojada) con una llave de API.
 * - `BackendLocal`: el SDK sobre un `AlmacenFiscal` (p. ej. SQLite en el equipo del negocio).
 */
import {
  esAutorizacionDePrueba,
  esDocumentoDePrueba,
  anular,
  buscarDocumento,
  emitir,
  esCAIValido,
  esFechaValida,
  ErrorValidacion,
  estadoAutorizacion,
  fechaHonduras,
  libroVentas as libroVentasNucleo,
  identificadorDe,
  registrarAutorizacion,
  validarAutorizacion,
  validarNuevaAutorizacion,
  type AlmacenFiscal,
  type AutorizacionCAI,
  type DocumentoEntrada,
  type DocumentoFiscal,
  type Emisor,
  type Problema,
} from 'factura-hn';
import { createHash } from 'node:crypto';
import { crearCliente, ErrorFacturaHN, type ClienteFacturaHN } from '@factura-hn/cliente';
import { AlmacenSQLite, type BaseSQLite } from '@factura-hn/sqlite';
import { esCAIDemo } from './demo';
import { esLlaveApi } from './token';

/** JSON con las claves ordenadas: la misma entrada da siempre el mismo texto. */
function jsonEstable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(jsonEstable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${jsonEstable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Huella del contenido de una solicitud: la misma clave con otro contenido es un conflicto, no un reintento. */
export const huellaDe = (entrada: unknown) => createHash('sha256').update(jsonEstable(entrada)).digest('hex');

/** Lo que la herramienta envía: el documento sin emisor (el emisor es el del negocio configurado). */
export type EntradaSinEmisor = Omit<DocumentoEntrada, 'emisor'>;

export interface EstadoCAI {
  cai: string;
  tipoDocumento: string;
  serie: string;
  rango: string;
  fechaLimiteEmision: string;
  vigente: boolean;
  correlativosRestantes: number;
  diasRestantes: number;
  alertas: Problema[];
  /** Demo de un punto que ya tiene un CAI real: retirada, sin números. */
  retirada: boolean;
}

/**
 * Persona que opera: queda en la bitácora; con `imprimir`, también en el documento («Atendido por»).
 * Si la herramienta no lo indica, se usa el operador configurado del servidor (`FHN_OPERADOR`).
 */
export interface OpcionesOperador {
  operador?: string;
  imprimirOperador?: boolean;
}

export interface OpcionesEmision extends OpcionesOperador {
  signal?: AbortSignal;
  /** El servidor omitió la confirmación porque la emisión solo puede ser de prueba. */
  soloPrueba?: boolean;
}

/**
 * Resultado de emitir. `repetido` es true cuando la clave de idempotencia ya se había usado con esta misma venta:
 * se devuelve el documento ya emitido y no se emite otro.
 */
export interface ResultadoEmision {
  documento: DocumentoFiscal;
  repetido: boolean;
}

/** Autorización recién registrada, con las advertencias del núcleo (p. ej. vigencia mayor de un año). */
export interface ResultadoRegistroCAI {
  autorizacion: AutorizacionCAI;
  advertencias: Problema[];
}

/** Una página de documentos de un período: `hayMas` dice si quedaron más fuera. */
export interface ListaDocumentos {
  documentos: DocumentoFiscal[];
  hayMas: boolean;
}

export interface Backend {
  readonly nombre: string;
  /** Establecimiento y punto de emisión en que emite este servidor, si se conocen. */
  readonly punto?: { establecimiento?: string; puntoEmision?: string };
  /** Indica si el backend admite emitir sin valor fiscal y puede garantizarlo con `soloPrueba`. */
  emisionDePrueba?(): boolean | Promise<boolean>;
  emitir(entrada: EntradaSinEmisor, idempotencyKey: string, opciones?: OpcionesEmision): Promise<ResultadoEmision>;
  /** Registra una autorización del SAR (CAI, rango y fecha límite) con las validaciones del núcleo. */
  registrarCAI(autorizacion: AutorizacionCAI, signal?: AbortSignal): Promise<ResultadoRegistroCAI>;
  consultar(numero: string, signal?: AbortSignal): Promise<DocumentoFiscal | null>;
  anular(numero: string, motivo: string, opciones?: { operador?: string; signal?: AbortSignal }): Promise<DocumentoFiscal>;
  estadoCAI(): Promise<EstadoCAI[]>;
  /** Libro de ventas sin los documentos de prueba; `excluidos` dice cuántos quedaron fuera. */
  libroVentas(desde: string, hasta: string): Promise<{ filas: unknown[]; resumen: unknown; excluidos: number }>;
  /** Documentos de un período (también los de prueba), por fecha y número; a lo sumo `limite`. */
  listarDocumentos(desde: string, hasta: string, limite: number, signal?: AbortSignal): Promise<ListaDocumentos>;
  /** Rol de la llave: `caja` no anula ni registra CAI. Sin API (SQLite local), `admin`. */
  rol(): Promise<'admin' | 'caja'>;
  /**
   * Revisa una autorización sin registrarla (lanza `ErrorBackend` si no se puede): así la confirmación del usuario
   * se pide solo si el registro puede hacerse.
   */
  revisarCAI(autorizacion: AutorizacionCAI): Promise<void>;
}

/** Error con la lista de problemas fiscales, para mostrarla tal cual al usuario. */
export class ErrorBackend extends Error {
  constructor(
    public readonly codigo: string,
    mensaje: string,
    public readonly errores: Problema[] = [],
  ) {
    super(mensaje);
  }
}

const errorDe = (codigo: string, mensaje: string, campo?: string) => new ErrorBackend(codigo, mensaje, [{ codigo, mensaje, ...(campo ? { campo } : {}) }]);

const exigirSoloPrueba = (dePrueba: boolean | undefined, soloPrueba: boolean | undefined) => {
  if (soloPrueba && !dePrueba) throw errorDe('CONFIRMACION_NO_DISPONIBLE', 'La emisión podría tener valor fiscal. Confírmala antes de continuar.');
};

/**
 * El CAI ficticio no entra por registrar-cai: vive solo en la base de demostración que crea `init --demo`, y
 * esa base no recibe CAI reales. Así un documento de prueba no se mezcla con la numeración fiscal del negocio.
 */
function exigirCAIReal(a: AutorizacionCAI) {
  if (esCAIDemo(a.cai)) throw errorDe('CAI_DEMO', `El CAI ${a.cai} es el ficticio de prueba, no uno de una resolución del SAR.`, 'cai');
}

/**
 * Lo que el MCP exige además del núcleo antes de registrar un CAI (es irreversible): la forma de un CAI del SAR
 * (6-6-6-6-6-2 hexadecimal; uno mal copiado quedaría impreso en documentos fiscales) y una fecha límite que no haya
 * pasado (con un CAI vencido no se puede emitir).
 */
export function problemasExtraCAI(a: AutorizacionCAI, hoy: string): Problema[] {
  const problemas: Problema[] = [];
  const cai = String(a.cai ?? '').trim();
  // Un CAI con espacios o signos ya lo rechaza el núcleo (CAI_FORMATO): no se repite el error.
  if (cai && !esCAIDemo(cai) && /^[A-Za-z0-9-]+$/.test(cai) && !esCAIValido(cai)) {
    problemas.push({
      codigo: 'CAI_FORMATO',
      mensaje: `El CAI "${cai}" no tiene la forma de un CAI del SAR: seis grupos de dígitos y letras A-F separados por guiones (6-6-6-6-6-2), p. ej. A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-D4.`,
      campo: 'cai',
    });
  }
  if (esFechaValida(a.fechaLimiteEmision) && a.fechaLimiteEmision < hoy) {
    problemas.push({
      codigo: 'AUTORIZACION_VENCIDA',
      mensaje: `La fecha límite de emisión (${a.fechaLimiteEmision}) ya pasó: con este CAI no se puede emitir. Revisa la fecha en la resolución.`,
      campo: 'fechaLimiteEmision',
    });
  }
  return problemas;
}

const errorValidacion = (problemas: Problema[]) => new ErrorBackend('VALIDACION', problemas.map((p) => p.mensaje).join(' '), problemas);

/**
 * Revisa una autorización contra una base SQLite sin registrarla: CAI real, base que no sea de demostración, las
 * reglas del núcleo contra los CAI del mismo punto de emisión y las de `problemasExtraCAI`.
 */
export async function revisarCAIEnAlmacen(almacen: AlmacenFiscal, db: Pick<BaseSQLite, 'prepare'>, a: AutorizacionCAI, hoy: string): Promise<void> {
  exigirCAIReal(a);
  if (caisDeBase(db).ficticios.length) {
    throw errorDe('BASE_DEMO', 'Esta base es de demostración (tiene el CAI ficticio): no recibe CAI reales.', 'cai');
  }
  const delPunto = await almacen.transaccion(async (tx) => {
    const tipos = [...new Set(['01', '06', '07', String(a.tipoDocumento)])] as AutorizacionCAI['tipoDocumento'][];
    const todas: AutorizacionCAI[] = [];
    for (const tipoDocumento of tipos) todas.push(...(await tx.autorizaciones(identificadorDe({ ...a, tipoDocumento }))));
    return todas;
  });
  const problemas = [...validarNuevaAutorizacion(delPunto, a), ...problemasExtraCAI(a, hoy)];
  if (problemas.length) throw errorValidacion(problemas);
}

/** Advertencias de una autorización válida (el mismo criterio que `esAdvertencia` del núcleo). */
const advertenciasDe = (a: AutorizacionCAI) => validarAutorizacion(a).filter((p) => p.codigo.startsWith('AVISO_') || p.codigo.endsWith('_ADVERTENCIA'));

const resumirEstado = (a: AutorizacionCAI, ultimo: number | null, hoy: string, puntoConReal: boolean): EstadoCAI => {
  const consumido = Math.max(ultimo ?? 0, a.ultimoEmitidoAntes ?? 0);
  const u = consumido < a.rangoInicial ? null : Math.min(consumido, a.rangoFinal);
  const e = estadoAutorizacion(a, u, { hoy, puntoConReal });
  return {
    cai: a.cai,
    tipoDocumento: a.tipoDocumento,
    serie: identificadorDe(a),
    rango: `${a.rangoInicial}–${a.rangoFinal}`,
    fechaLimiteEmision: a.fechaLimiteEmision,
    vigente: e.vigente,
    correlativosRestantes: e.correlativosRestantes,
    diasRestantes: e.diasRestantes,
    alertas: e.alertas,
    retirada: e.retirada === true,
  };
};

/**
 * CAI de una base SQLite, en autorizaciones y en documentos: `ficticios` (de prueba) y `reales`. Una base con algún
 * CAI ficticio es de demostración (la crea `init --demo`).
 */
export function caisDeBase(db: Pick<BaseSQLite, 'prepare'>): { ficticios: string[]; reales: string[] } {
  const filas = db
    .prepare("SELECT cai FROM fhn_autorizaciones UNION SELECT json_extract(datos, '$.cai') AS cai FROM fhn_documentos")
    .all() as { cai: string | null }[];
  const cais = filas.map((f) => f.cai).filter((c): c is string => Boolean(c));
  return { ficticios: cais.filter((c) => esCAIDemo(c)), reales: cais.filter((c) => !esCAIDemo(c)) };
}

/**
 * Registra un CAI real en una base SQLite con `registrarAutorizacion` del núcleo (mismas validaciones). Rechaza el
 * CAI ficticio (`CAI_DEMO`) y toda base de demostración (`BASE_DEMO`), en cualquier serie: sus números ya se usaron
 * en documentos de prueba. La usan la herramienta `registrar_cai` y el comando `registrar-cai`.
 */
export async function registrarCAIEnAlmacen(
  almacen: AlmacenFiscal,
  db: Pick<BaseSQLite, 'prepare'>,
  a: AutorizacionCAI,
  opciones: { reloj?: () => Date; actor?: string; operador?: string } = {},
): Promise<ResultadoRegistroCAI> {
  return traduciendo(async () => {
    await revisarCAIEnAlmacen(almacen, db, a, fechaHonduras((opciones.reloj ?? (() => new Date()))()));
    const autorizacion = await registrarAutorizacion(almacen, a, opciones);
    return { autorizacion, advertencias: advertenciasDe(autorizacion) };
  });
}

/**
 * Dónde se guardan las claves de idempotencia. `guardar` corre **dentro** de la transacción de emisión
 * (`alEmitir`) y debe lanzar si la clave ya existe: así no hay documento sin clave ni clave sin documento, y
 * de dos reintentos simultáneos solo uno emite.
 */
export interface RegistroClaves {
  buscar(clave: string): { numero: string; huella: string } | null | Promise<{ numero: string; huella: string } | null>;
  guardar(clave: string, numero: string, huella: string): void | Promise<void>;
}

/**
 * Claves en la misma base SQLite que el almacén. Con `punto` (NNN-NNN) se escribe por punto y se leen las
 * claves antiguas del mismo punto. Sin `punto` se conserva el registro global original.
 */
export function clavesSQLite(db: { exec(sql: string): unknown; prepare(sql: string): { run(...p: unknown[]): unknown; get(...p: unknown[]): unknown } }, punto?: string): RegistroClaves {
  db.exec('CREATE TABLE IF NOT EXISTS mcp_claves (clave TEXT PRIMARY KEY, numero TEXT NOT NULL, huella TEXT NOT NULL)');
  if (punto !== undefined) {
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_claves_por_punto (
      punto TEXT NOT NULL, clave TEXT NOT NULL, numero TEXT NOT NULL, huella TEXT NOT NULL, PRIMARY KEY (punto, clave)
    )`);
    const porPunto = db.prepare('SELECT numero, huella FROM mcp_claves_por_punto WHERE punto = ? AND clave = ?');
    const anterior = db.prepare('SELECT numero, huella FROM mcp_claves WHERE clave = ? AND substr(numero, 1, 7) = ?');
    const insertar = db.prepare('INSERT INTO mcp_claves_por_punto (punto, clave, numero, huella) VALUES (?, ?, ?, ?)');
    return {
      buscar: (c) => (porPunto.get(punto, c) ?? anterior.get(c, punto) ?? null) as Awaited<ReturnType<RegistroClaves['buscar']>>,
      guardar: (c, n, h) => {
        if (anterior.get(c, punto)) throw new Error('La clave ya existe en este punto.');
        insertar.run(punto, c, n, h);
      },
    };
  }
  return {
    buscar: (c) => (db.prepare('SELECT numero, huella FROM mcp_claves WHERE clave = ?').get(c) as { numero: string; huella: string } | undefined) ?? null,
    guardar: (c, n, h) => void db.prepare('INSERT INTO mcp_claves (clave, numero, huella) VALUES (?, ?, ?)').run(c, n, h),
  };
}

/** Base SQLite abierta (`node:sqlite` o `better-sqlite3`). Para `node:sqlite`, `location()` es null en memoria. */
export type BaseSQLiteMCP = BaseSQLite & { location?: () => string | null };

/**
 * Backend con el SDK sobre una base SQLite en archivo de este equipo. Documentos, bitácora y claves de
 * idempotencia van en la misma base y la misma transacción. No hay modo en memoria: una caja que pierde sus
 * documentos al reiniciar pierde números consumidos (Art. 41) y la clave de un reintento.
 */
export class BackendLocal implements Backend {
  readonly nombre = 'sdk-local';
  private readonly claves: RegistroClaves;
  private readonly almacen: AlmacenFiscal;
  private readonly idPunto: string;
  constructor(
    private readonly o: {
      db: BaseSQLiteMCP;
      emisor: Emisor;
      establecimiento: string;
      puntoEmision: string;
      reloj?: () => Date;
      /** Quién opera el servidor MCP, para la bitácora. Por defecto `mcp`. */
      actor?: string;
      /** Persona por defecto, p. ej. de `FHN_OPERADOR`. */
      operador?: string;
    },
  ) {
    if (o.db.location?.() === null) {
      throw new Error('El MCP local necesita una base SQLite en archivo (FHN_SQLITE=./factura.db), no en memoria.');
    }
    this.almacen = new AlmacenSQLite(o.db);
    this.idPunto = identificadorDe({ ...this.punto, tipoDocumento: '01' }).slice(0, -3);
    this.claves = clavesSQLite(o.db, this.idPunto);
  }

  /** El almacén fiscal de esta base (para registrar CAI o consultar con el SDK). */
  get almacenFiscal(): AlmacenFiscal {
    return this.almacen;
  }

  get punto() {
    return { establecimiento: this.o.establecimiento, puntoEmision: this.o.puntoEmision };
  }

  emisionDePrueba(): boolean {
    // El núcleo deja de usar autorizaciones ficticias cuando el punto tiene un CAI real.
    const serie = this.o.db.prepare('SELECT cai FROM fhn_autorizaciones WHERE identificador IN (?, ?, ?)');
    const autorizaciones = serie.all(`${this.idPunto}-01`, `${this.idPunto}-06`, `${this.idPunto}-07`) as Array<{ cai: string }>;
    return autorizaciones.length > 0 && autorizaciones.every(({ cai }) => esCAIDemo(cai));
  }

  private almacenCancelable(signal?: AbortSignal): AlmacenFiscal {
    if (!signal) return this.almacen;
    return {
      transaccion: (fn) => this.almacen.transaccion(async (tx) => {
        signal.throwIfAborted();
        const resultado = await fn(tx);
        signal.throwIfAborted();
        return resultado;
      }),
    };
  }

  async emitir(entrada: EntradaSinEmisor, idempotencyKey: string, opciones: OpcionesEmision = {}): Promise<ResultadoEmision> {
    const { signal, soloPrueba } = opciones;
    signal?.throwIfAborted();
    const operador = opciones.operador ?? this.o.operador;
    if (opciones.imprimirOperador) {
      if (!operador) throw new ErrorBackend('OPERADOR_REQUERIDO', 'Para imprimir el operador, indica quién atiende.', [{ codigo: 'OPERADOR_REQUERIDO', mensaje: 'Para imprimir el operador, indica quién atiende.', campo: 'operador' }]);
      entrada = { ...entrada, operador };
    }
    // El operador solo cambia la venta si se imprime (ya está en `entrada`).
    const huella = huellaDe(entrada);
    const repetido = async () => {
      const r = await this.claves.buscar(idempotencyKey);
      if (!r) return null;
      if (r.huella !== huella) {
        const m = 'Esta clave de idempotencia ya se usó con otra venta. Usa una clave nueva para una venta nueva.';
        throw new ErrorBackend('IDEMPOTENCIA_CONFLICTO', m, [{ codigo: 'IDEMPOTENCIA_CONFLICTO', mensaje: m }]);
      }
      const doc = await this.consultar(r.numero);
      signal?.throwIfAborted();
      if (doc) exigirSoloPrueba(esDocumentoDePrueba(doc), soloPrueba);
      return doc ? { documento: doc, repetido: true } : null;
    };
    const previo = await repetido();
    if (previo) return previo;
    try {
      signal?.throwIfAborted();
      const documento = await emitir({ ...entrada, emisor: this.o.emisor } as DocumentoEntrada, {
        almacen: this.almacenCancelable(signal),
        establecimiento: this.o.establecimiento,
        puntoEmision: this.o.puntoEmision,
        opciones: { reloj: this.o.reloj },
        actor: this.o.actor ?? 'mcp',
        operador,
        alEmitir: async (doc) => {
          exigirSoloPrueba(esDocumentoDePrueba(doc), soloPrueba);
          await this.claves.guardar(idempotencyKey, doc.numero, huella);
        },
      });
      return { documento, repetido: false };
    } catch (e) {
      signal?.throwIfAborted();
      // Otro intento con la misma clave ganó la carrera: esta emisión se revirtió y se devuelve aquella.
      const ganador = await repetido();
      if (ganador) return ganador;
      throw traducir(e);
    }
  }
  consultar(numero: string) {
    return buscarDocumento(this.almacen, numero);
  }
  registrarCAI(a: AutorizacionCAI, signal?: AbortSignal): Promise<ResultadoRegistroCAI> {
    signal?.throwIfAborted();
    return registrarCAIEnAlmacen(this.almacenCancelable(signal), this.o.db, a, { reloj: this.o.reloj, actor: this.o.actor ?? 'mcp', operador: this.o.operador });
  }
  async revisarCAI(a: AutorizacionCAI): Promise<void> {
    return traduciendo(() => revisarCAIEnAlmacen(this.almacen, this.o.db, a, fechaHonduras((this.o.reloj ?? (() => new Date()))())));
  }
  /** En SQLite local no hay llaves: quien tiene la base puede todo. */
  async rol(): Promise<'admin'> {
    return 'admin';
  }
  async anular(numero: string, motivo: string, opciones: { operador?: string; signal?: AbortSignal } = {}) {
    opciones.signal?.throwIfAborted();
    return traduciendo(() => anular(numero, {
      almacen: this.almacenCancelable(opciones.signal), motivo, reloj: this.o.reloj, actor: this.o.actor ?? 'mcp', operador: opciones.operador ?? this.o.operador,
    }));
  }
  async estadoCAI(): Promise<EstadoCAI[]> {
    const hoy = fechaHonduras((this.o.reloj ?? (() => new Date()))());
    return this.almacen.transaccion(async (tx) => {
      // Notas antes que facturas: el mismo orden de bloqueo que registrarAutorizacion.
      const series: Array<{ auts: AutorizacionCAI[]; ultimo: number | null }> = [];
      for (const tipoDocumento of ['06', '07', '01'] as const) {
        const id = identificadorDe({ establecimiento: this.o.establecimiento, puntoEmision: this.o.puntoEmision, tipoDocumento });
        const auts = await tx.autorizaciones(id);
        if (!auts.length) continue;
        const { ultimo } = await tx.bloquearSerie(id);
        series.push({ auts, ultimo });
      }
      const puntoConReal = series.some((s) => s.auts.some((a) => !esAutorizacionDePrueba(a)));
      return series
        .flatMap((s) => s.auts.map((a) => resumirEstado(a, s.ultimo, hoy, puntoConReal)))
        .sort((x, y) => x.serie.localeCompare(y.serie));
    });
  }
  async libroVentas(desde: string, hasta: string) {
    const docs = await this.almacen.transaccion((tx) => tx.documentos({ desde, hasta }));
    return libroVentasNucleo(docs);
  }
  async listarDocumentos(desde: string, hasta: string, limite: number, signal?: AbortSignal): Promise<ListaDocumentos> {
    signal?.throwIfAborted();
    const docs = await this.almacenCancelable(signal).transaccion((tx) => tx.documentos({ desde, hasta }));
    const ordenados = [...docs].sort((x, y) => x.fechaEmision.localeCompare(y.fechaEmision) || x.numero.localeCompare(y.numero));
    return { documentos: ordenados.slice(0, limite), hayMas: ordenados.length > limite };
  }
}

export class BackendApi implements Backend {
  readonly nombre = 'api';
  private readonly c: ClienteFacturaHN;
  /** `operador`: persona por defecto; va en la cabecera X-Operador de cada solicitud. */
  private rolConocido: Promise<'admin' | 'caja'> | null;
  /** `rol`: el de la llave, si ya se conoce (p. ej. el MCP remoto lo lee de `GET /v1/sesion` al abrir la sesión). */
  constructor(private readonly o: { url: string; llave: string; establecimiento?: string; puntoEmision?: string; operador?: string; fetch?: typeof fetch; rol?: 'admin' | 'caja' }) {
    this.c = crearCliente(o);
    this.punto = { establecimiento: o.establecimiento, puntoEmision: o.puntoEmision };
    this.rolConocido = o.rol ? Promise.resolve(o.rol) : null;
  }
  readonly punto: { establecimiento?: string; puntoEmision?: string };

  /** Rol de la llave, de `GET /v1/sesion` (se pregunta una vez). */
  rol(): Promise<'admin' | 'caja'> {
    this.rolConocido ??= this.c.sesion().then(
      (s): 'admin' | 'caja' => (s.llave.rol === 'caja' ? 'caja' : 'admin'),
      (e: unknown) => {
        this.rolConocido = null;
        throw traducir(e);
      },
    );
    return this.rolConocido;
  }
  async revisarCAI(a: AutorizacionCAI): Promise<void> {
    exigirCAIReal(a);
    if ((await this.rol()) === 'caja') throw errorDe('SOLO_ADMIN', 'Registrar un CAI requiere una llave con rol admin.');
    const delNucleo = validarAutorizacion(a).filter((p) => !p.codigo.startsWith('AVISO_') && !p.codigo.endsWith('_ADVERTENCIA'));
    const problemas = [...delNucleo, ...problemasExtraCAI(a, fechaHonduras(new Date()))];
    if (problemas.length) throw errorValidacion(problemas);
  }
  async listarDocumentos(desde: string, hasta: string, limite: number, signal?: AbortSignal): Promise<ListaDocumentos> {
    return traduciendo(async () => {
      const p = await this.cliente(signal).paginaDocumentos(desde, hasta, { limite });
      return { documentos: p.documentos as unknown as DocumentoFiscal[], hayMas: p.hayMas };
    });
  }

  emisionDePrueba(): boolean {
    // La API comprueba la marca de la llave contra el modo del tenant en cada operación.
    return esLlaveApi(this.o.llave) && this.o.llave.startsWith('fhn_test_');
  }

  private cliente(signal?: AbortSignal): ClienteFacturaHN {
    if (!signal) return this.c;
    signal.throwIfAborted();
    const f = this.o.fetch ?? fetch;
    return crearCliente({
      ...this.o,
      fetch: (entrada, init) => f(new Request(entrada, { ...init, signal })),
    });
  }

  async emitir(entrada: EntradaSinEmisor, idempotencyKey: string, opciones: OpcionesEmision = {}): Promise<ResultadoEmision> {
    exigirSoloPrueba(this.emisionDePrueba(), opciones.soloPrueba);
    return traduciendo(async () => {
      const extra = {
        ...(opciones.operador !== undefined ? { operador: opciones.operador } : {}),
        ...(opciones.imprimirOperador ? { imprimirOperador: true } : {}),
      };
      const { documento, repetida } = await this.cliente(opciones.signal).emitir({ ...this.punto, ...extra, documento: entrada as never }, { idempotencyKey });
      return { documento: documento as unknown as DocumentoFiscal, repetido: repetida };
    });
  }
  async consultar(numero: string, signal?: AbortSignal) {
    try {
      return (await this.cliente(signal).documento(numero)) as unknown as DocumentoFiscal;
    } catch (e) {
      if (e instanceof ErrorFacturaHN && e.estado === 404) return null;
      throw traducir(e);
    }
  }
  async anular(numero: string, motivo: string, opciones: { operador?: string; signal?: AbortSignal } = {}) {
    return traduciendo(async () => (await this.cliente(opciones.signal).anular(numero, motivo, { operador: opciones.operador })) as unknown as DocumentoFiscal);
  }
  async registrarCAI(a: AutorizacionCAI, signal?: AbortSignal): Promise<ResultadoRegistroCAI> {
    exigirCAIReal(a);
    const extra = problemasExtraCAI(a, fechaHonduras(new Date()));
    if (extra.length) throw errorValidacion(extra);
    return traduciendo(async () => {
      const autorizacion = (await this.cliente(signal).registrarAutorizacion(a as never)) as unknown as AutorizacionCAI;
      return { autorizacion, advertencias: advertenciasDe(autorizacion) };
    });
  }
  async estadoCAI() {
    return traduciendo(() => this.estadoCAISinTraducir());
  }
  private async estadoCAISinTraducir(): Promise<EstadoCAI[]> {
    const auts = await this.c.autorizaciones();
    return Promise.all(
      auts.map(async (a) => {
        const e = await this.c.estadoAutorizacion(a.cai);
        return {
          cai: a.cai, tipoDocumento: a.tipoDocumento, serie: `${a.establecimiento}-${a.puntoEmision}-${a.tipoDocumento}`,
          rango: `${a.rangoInicial}–${a.rangoFinal}`, fechaLimiteEmision: a.fechaLimiteEmision, vigente: e.vigente,
          correlativosRestantes: e.correlativosRestantes, diasRestantes: e.diasRestantes, alertas: e.alertas,
          retirada: e.retirada,
        };
      }),
    );
  }
  async libroVentas(desde: string, hasta: string) {
    return traduciendo(() => this.c.libroVentas(desde, hasta));
  }
}

/** Corre `fn` y, si falla, lanza su error traducido (ver `traducir`). */
async function traduciendo<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw traducir(e);
  }
}

function traducir(e: unknown): unknown {
  if (e instanceof ErrorBackend) return e;
  if (e instanceof ErrorValidacion) return new ErrorBackend('VALIDACION', e.message, e.errores);
  if (e instanceof ErrorFacturaHN) return new ErrorBackend(e.codigo, e.message, e.errores);
  // fetch rechaza con TypeError cuando no hay conexión (API apagada, URL mal escrita).
  if (e instanceof TypeError && /fetch/i.test(e.message)) {
    return errorDe('API_INACCESIBLE', `No se pudo conectar con la API de factura-hn: ${e.message}.`);
  }
  return e;
}
