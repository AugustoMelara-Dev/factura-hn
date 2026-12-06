/**
 * MCP remoto: el mismo servidor MCP (las mismas herramientas, errores y confirmaciones que por stdio) por el
 * transporte Streamable HTTP, para usarlo como conector personalizado en Claude (web, escritorio y móvil), en ChatGPT
 * o con el MCP Inspector.
 *
 * Corre como su propio proceso y habla con la API de factura-hn por HTTP, con una llave de API por conexión:
 * - `POST|GET|DELETE /mcp` con `Authorization: Bearer <llave fhn_… o token fhnmcp_…>`: MCP Inspector, un agente
 *   propio o un cliente que manda cabeceras.
 * - `POST|GET|DELETE /mcp/<token>`: compatibilidad opcional (`FHN_MCP_URL_LEGADA=1`, o `FHN_MCP_SOLO_URL=1`) para
 *   clientes que solo aceptan una URL, como un conector personalizado de Claude o ChatGPT. El token `fhnmcp_…` lo crea
 *   `factura-hn-api llave crear … --mcp`; de él se deriva la llave (ver `token.ts`). Desactivada por defecto.
 * Un token `fhnmcp_` (en la URL o por Bearer) solo vale si es de una llave de caja: no anula ni administra.
 *
 * No guarda datos ni credenciales: cada sesión MCP vive en memoria, atada a su llave, y vence por inactividad. La API
 * hace todo lo demás (aislamiento por tenant con RLS, límites, idempotencia, reglas fiscales).
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { finished } from 'node:stream/promises';
import { StreamableHTTPServerTransport, type EventStore } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isJsonContentType } from '@modelcontextprotocol/sdk/shared/mediaType.js';
import { isInitializeRequest, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { crearCliente, ErrorFacturaHN, type Sesion as SesionApi } from '@factura-hn/cliente';
import { BackendApi } from './backend';
import { crearServidorMCP, type OpcionesServidorMCP } from './servidor';
import { esLlaveApi, llaveDeTokenMcp } from './token';
import { versionPaquete } from './version';

/** Orígenes de navegador aceptados por defecto (si la solicitud trae `Origin`): los clientes web conocidos. */
export const ORIGENES_MCP_POR_DEFECTO = ['https://claude.ai', 'https://claude.com', 'https://chatgpt.com', 'https://chat.openai.com'] as const;

export interface OpcionesMcpHttp extends Pick<OpcionesServidorMCP, 'permitirEmisionesSinConfirmacion'> {
  /** URL de la API de factura-hn (p. ej. la de la red privada del proveedor). */
  urlApi: string;
  /**
   * Dónde emite una sesión abierta con una llave sin caja (admin). Por defecto 000 y 001. Una llave de caja emite
   * siempre en su propio punto de emisión, el que devuelve `GET /v1/sesion`.
   */
  establecimiento?: string;
  puntoEmision?: string;
  /**
   * Proxies delante de este servidor, como `FHN_PROXIES_DE_CONFIANZA` de la API: 0 (por defecto) usa la dirección del
   * socket; N usa la N-ésima de `X-Forwarded-For` desde la derecha; una lista, solo si el socket es uno de ellos.
   */
  proxiesDeConfianza?: number | readonly string[];
  /** Cabecera con la dirección del cliente que pone el proxy de confianza (p. ej. `fly-client-ip`). Nunca por defecto. */
  cabeceraIpCliente?: string;
  /** Redes (IP o CIDR) de los proxies cuyo `cabeceraIpCliente` se cree. Sin ellas, la cabecera se ignora. */
  redesIpCliente?: readonly string[];
  /** Orígenes aceptados cuando la solicitud trae `Origin` (protección contra DNS rebinding). Sin `Origin`, se acepta. */
  origenes?: readonly string[];
  /** Sesiones MCP abiertas a la vez en el proceso. Por defecto 100. */
  maxSesiones?: number;
  /** Sesiones abiertas a la vez por llave; la más vieja se cierra al abrir otra. Por defecto 3. */
  sesionesPorLlave?: number;
  /**
   * Sesiones por tenant y por dirección. Una admisión solo puede reemplazar sesiones de su propio tenant.
   * Si el cupo de la dirección está ocupado por otros tenants, se rechaza la admisión. Por defecto 3 y 6.
   */
  sesionesPorTenant?: number;
  sesionesPorIp?: number;
  /** Llaves o tokens que la API rechazó, por minuto por dirección; más allá, 429 sin preguntarle. Por defecto 10. */
  rechazosPorMinutoIp?: number;
  /** Consultas de autenticación simultáneas en el proceso y por dirección. Por defecto 32 y 4. */
  maxValidaciones?: number;
  validacionesPorIp?: number;
  /** Plazo en ms para que la API responda a una consulta de autenticación. Por defecto 5000. */
  validacionTimeoutMs?: number;
  /** Bytes de eventos guardados para reconexión: por sesión y en todo el proceso. Por defecto 1 MiB y 64 MiB. */
  maxBytesEventosSesion?: number;
  maxBytesEventos?: number;
  /** Una sesión sin solicitudes durante este tiempo se cierra. Por defecto 15 minutos. */
  sesionInactivaMs?: number;
  /** Solicitudes por minuto por dirección y por llave. Por defecto 60 y 60. */
  solicitudesPorMinutoIp?: number;
  solicitudesPorMinutoLlave?: number;
  /** Bytes de un cuerpo de solicitud. Por defecto 64 KiB. */
  maxCuerpo?: number;
  /** Caracteres del resultado de una herramienta (ver `maxResultado` de `crearServidorMCP`). Por defecto 65 536. */
  maxResultado?: number;
  /** Acepta `Authorization: Bearer` en `/mcp`. Por defecto true. */
  permitirBearer?: boolean;
  /** Acepta la ruta antigua `/mcp/<token>`. Desactivada por defecto, salvo en el modo solo URL. */
  permitirUrlLegada?: boolean;
  /** fetch hacia la API (para pruebas). */
  fetch?: typeof fetch;
  registrar?: (mensaje: string, error?: unknown) => void;
}

/** Token bucket por clave (como el de la API), en memoria: con una sola réplica el límite es exacto. */
class Cubetas {
  private readonly c = new Map<string, { fichas: number; t: number }>();
  constructor(private readonly porMinuto: number) {}
  /** 0 si se permite, o los segundos a esperar. */
  tomar(clave: string): number {
    const t = Date.now();
    const b = this.c.get(clave) ?? { fichas: this.porMinuto, t };
    b.fichas = Math.min(this.porMinuto, b.fichas + ((t - b.t) / 60_000) * this.porMinuto);
    b.t = t;
    if (!this.c.has(clave) && this.c.size >= 10_000) this.c.delete(this.c.keys().next().value!);
    this.c.set(clave, b);
    if (b.fichas >= 1) {
      b.fichas -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil(((1 - b.fichas) * 60) / this.porMinuto));
  }
  /** Como `tomar`, sin gastar ficha. */
  espera(clave: string, reservadas = 0): number {
    const b = this.c.get(clave);
    const fichas = (b ? Math.min(this.porMinuto, b.fichas + ((Date.now() - b.t) / 60_000) * this.porMinuto) : this.porMinuto) - reservadas;
    return fichas >= 1 ? 0 : Math.max(1, Math.ceil(((1 - fichas) * 60) / this.porMinuto));
  }
}

/** Bytes de eventos guardados entre todas las sesiones del proceso. */
interface PresupuestoEventos {
  usados: number;
  readonly maximo: number;
}

/**
 * Eventos de cada sesión, para que un cliente que se reconecta (`Last-Event-ID`) reciba lo que se perdió. Acotado
 * por cantidad y por bytes en la sesión, y por bytes en todo el proceso: al pasar un tope se descartan los más
 * viejos (un cliente que se reconecta tarde no los recibe y, si hace falta, repite la solicitud).
 */
export class EventosEnMemoria implements EventStore {
  private readonly eventos: Array<{ id: string; stream: string; mensaje: JSONRPCMessage; bytes: number }> = [];
  private bytes = 0;
  private cerrado = false;
  constructor(
    private readonly global: PresupuestoEventos,
    private readonly maximo = 200,
    private readonly maxBytes = 1024 * 1024,
  ) {}
  private descartarViejo(): boolean {
    const e = this.eventos.shift();
    if (!e) return false;
    this.bytes -= e.bytes;
    this.global.usados -= e.bytes;
    return true;
  }
  async storeEvent(stream: string, mensaje: JSONRPCMessage): Promise<string> {
    const id = `${stream}_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    if (this.cerrado) return id;
    const bytes = Buffer.byteLength(`event: message\nid: ${id}\ndata: ${JSON.stringify(mensaje)}\n\n`);
    // Un evento que no cabe ni solo no se guarda: el cliente lo recibe igual; solo no se puede repetir.
    if (bytes > this.maxBytes || bytes > this.global.maximo) return id;
    while (this.eventos.length >= this.maximo || this.bytes + bytes > this.maxBytes) this.descartarViejo();
    while (this.global.usados + bytes > this.global.maximo) if (!this.descartarViejo()) return id;
    this.eventos.push({ id, stream, mensaje, bytes });
    this.bytes += bytes;
    this.global.usados += bytes;
    return id;
  }
  /** Devuelve al presupuesto global lo que ocupaba esta sesión y descarta resultados tardíos. */
  liberar(): void {
    this.cerrado = true;
    while (this.descartarViejo());
  }
  get ocupados(): number {
    return this.bytes;
  }
  async getStreamIdForEventId(id: string): Promise<string | undefined> {
    return this.eventos.find((e) => e.id === id)?.stream;
  }
  async replayEventsAfter(ultimo: string, { send }: { send: (id: string, m: JSONRPCMessage) => Promise<void> }): Promise<string> {
    const i = this.eventos.findIndex((e) => e.id === ultimo);
    if (i < 0) return '';
    const stream = this.eventos[i]!.stream;
    for (const e of this.eventos.slice(i + 1)) {
      if (this.cerrado) return '';
      if (e.stream === stream) await send(e.id, e.mensaje);
    }
    return this.cerrado ? '' : stream;
  }
}

interface Sesion {
  transporte: StreamableHTTPServerTransport;
  eventos: EventosEnMemoria;
  /** Huella de la llave con que se abrió: una solicitud con otra llave no entra a esta sesión. */
  huella: string;
  /** Tenant de la llave (de `GET /v1/sesion`) y dirección del cliente: cada uno tiene su cupo de sesiones. */
  tenant: string;
  alcance: string;
  ip: string;
  ultimoUso: number;
  inicializada: boolean;
}

const alcanceDe = ({ tenant, modoTenant, llave }: SesionApi) =>
  JSON.stringify([tenant, modoTenant, llave?.id, llave?.rol, llave?.establecimiento, llave?.puntoEmision]);

/** Rol de la llave de la sesión y su caja (el punto de emisión al que está atada, si lo tiene). */
function rolYCaja({ llave }: SesionApi): { rol: 'admin' | 'caja'; caja: { establecimiento: string; puntoEmision: string } | null } {
  const establecimiento = llave?.establecimiento;
  const puntoEmision = llave?.puntoEmision;
  return {
    rol: llave?.rol === 'caja' ? 'caja' : 'admin',
    caja: establecimiento && puntoEmision ? { establecimiento, puntoEmision } : null,
  };
}

/** Error JSON-RPC sin id, con el mensaje en español, y el estado HTTP. */
function responderError(res: ServerResponse, estado: number, mensaje: string, codigo = -32000, cabeceras: Record<string, string> = {}): void {
  if (res.destroyed) return;
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(estado, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    ...(estado === 401 ? { 'www-authenticate': 'Bearer' } : {}), ...cabeceras,
  });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: codigo, message: mensaje }, id: null }));
}

class ErrorHttp extends Error {
  constructor(
    readonly estado: number,
    mensaje: string,
    readonly codigo = -32000,
    readonly cabeceras: Record<string, string> = {},
  ) {
    super(mensaje);
  }
}

/** Lee el cuerpo con tope de bytes; más allá, 413 sin seguir leyendo. */
async function leerCuerpo(req: IncomingMessage, max: number): Promise<string> {
  const declarado = Number(req.headers['content-length']);
  if (Number.isFinite(declarado) && declarado > max) throw new ErrorHttp(413, `El cuerpo supera ${Math.floor(max / 1024)} KB.`);
  const partes: Buffer[] = [];
  let total = 0;
  for await (const p of req) {
    total += (p as Buffer).length;
    if (total > max) throw new ErrorHttp(413, `El cuerpo supera ${Math.floor(max / 1024)} KB.`);
    partes.push(p as Buffer);
  }
  return Buffer.concat(partes).toString('utf8');
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
/** Una dirección sin corchetes, en minúsculas y, la IPv4 mapeada en IPv6, como IPv4. */
const normalizar = (ip: string) => ip.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:(?=\d)/, '');

/**
 * Lee `FHN_IP_CLIENTE_REDES`: direcciones o rangos CIDR de los proxies cuyo `FHN_IP_CLIENTE_CABECERA` se cree.
 * Vacío es una lista vacía: sin redes de confianza, la cabecera no se usa.
 */
export function leerRedesIpCliente(texto: string | undefined): readonly string[] {
  const t = (texto ?? '').trim();
  if (!t) return [];
  const lista = t.split(',').map((s) => s.trim()).filter(Boolean);
  for (const entrada of lista) {
    const partes = entrada.split('/');
    const [dir, prefijo] = partes;
    const ip = normalizar(dir!);
    const tipo = isIP(ip);
    const max = tipo === 6 ? 128 : 32;
    if (partes.length > 2 || !tipo || (prefijo !== undefined && (!/^\d{1,3}$/.test(prefijo) || Number(prefijo) < 1 || Number(prefijo) > max))) {
      throw new Error(`FHN_IP_CLIENTE_REDES debe ser una lista de direcciones o rangos CIDR (no "${entrada}").`);
    }
  }
  if (!lista.length) throw new Error('FHN_IP_CLIENTE_REDES no puede quedar vacía si se define.');
  return lista;
}

const comprobadoresRedes = new WeakMap<readonly string[], (ip: string) => boolean>();

/** ¿La dirección es una de la lista o cae en uno de sus rangos? Se prepara una vez por lista. */
function esDeRedConfianza(lista: readonly string[], ip: string): boolean {
  let f = comprobadoresRedes.get(lista);
  if (!f) {
    const exactas = new Set<string>();
    const block = new BlockList();
    for (const entrada of lista) {
      const [dir, prefijo] = entrada.split('/');
      const valor = normalizar(dir!);
      if (prefijo === undefined) {
        exactas.add(valor);
        continue;
      }
      block.addSubnet(valor, Number(prefijo), isIP(valor) === 6 ? 'ipv6' : 'ipv4');
    }
    f = (dir: string) => {
      const valor = normalizar(dir);
      if (exactas.has(valor)) return true;
      const tipo = isIP(valor);
      return tipo !== 0 && block.check(valor, tipo === 6 ? 'ipv6' : 'ipv4');
    };
    comprobadoresRedes.set(lista, f);
  }
  return f(ip);
}
/** IPv6 por su /64; IPv4 tal cual. */
function agrupar(ip: string): string {
  const v = normalizar(ip);
  if (IPV4.test(v) || !v.includes(':')) return v;
  const [izq = '', der = ''] = v.split('::');
  const a = izq ? izq.split(':') : [];
  const b = der ? der.split(':') : [];
  const grupos = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return `${grupos.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/**
 * La dirección del cliente (sin agrupar), con las mismas reglas que la API (ver `OpcionesMcpHttp.proxiesDeConfianza`).
 * Es la que se manda a la API en `X-Forwarded-For`.
 */
export function direccionDelCliente(
  req: IncomingMessage,
  proxies: number | readonly string[] = 0,
  cabecera?: string,
  redesCliente: readonly string[] = [],
): string {
  const socket = normalizar(req.socket.remoteAddress ?? 'desconocida');
  const valida = (t: string | undefined) => (t && isIP(normalizar(t)) !== 0 ? normalizar(t) : undefined);
  // Solo se cree la cabecera del proxy si el socket viene de una de sus redes: una instancia accesible directa
  // no puede elegir su dirección (y con ella su cubeta de límites).
  if (cabecera && redesCliente.length && esDeRedConfianza(redesCliente, socket)) {
    const v = req.headers[cabecera.toLowerCase()];
    const t = valida((Array.isArray(v) ? v[0] : v)?.trim());
    if (t) return t;
  }
  const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (typeof proxies === 'number') {
    const t = proxies > 0 && xff.length >= proxies ? valida(xff[xff.length - proxies]) : undefined;
    if (t) return t;
  } else if (proxies.length) {
    // Cada proxy por su dirección exacta (no por su /64): otra máquina de la misma red no hereda la confianza.
    const confiables = new Set(proxies.map(normalizar));
    if (confiables.has(socket)) {
      for (let i = xff.length - 1; i >= 0; i--) {
        if (confiables.has(normalizar(xff[i]!))) continue;
        const t = valida(xff[i]);
        if (t) return t;
        break;
      }
    }
  }
  return socket;
}

/** La cubeta de la dirección del cliente para los límites: IPv4 tal cual, IPv6 por su /64. */
export function ipDelCliente(
  req: IncomingMessage,
  proxies: number | readonly string[] = 0,
  cabecera?: string,
  redesCliente: readonly string[] = [],
): string {
  return agrupar(direccionDelCliente(req, proxies, cabecera, redesCliente));
}

/**
 * fetch hacia la API con la dirección del cliente en `X-Forwarded-For`: así la API cuenta los intentos con llaves no
 * válidas de cada visitante por separado y no los de todos juntos (todos llegan desde este proceso). La API la cree
 * solo si tiene a este proceso en `FHN_PROXIES_DE_CONFIANZA`.
 */
function fetchConCliente(base: typeof fetch, direccion: string, signal?: AbortSignal): typeof fetch {
  return (async (entrada: RequestInfo | URL, init?: RequestInit) => {
    const solicitud = new Request(entrada, init);
    const cabeceras = new Headers(solicitud.headers);
    cabeceras.set('x-forwarded-for', direccion);
    return base(new Request(solicitud, { headers: cabeceras, ...(signal ? { signal, cache: 'no-store' } : {}) }));
  }) as typeof fetch;
}

export interface ManejadorMcpHttp {
  /** Atiende una solicitud de node:http. Nunca lanza: los errores se responden en JSON-RPC. */
  manejar(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Sesiones abiertas. */
  sesiones(): number;
  /** Cierra las sesiones y el barrido de inactivas. */
  cerrar(): Promise<void>;
}

export function crearManejadorMcpHttp(o: OpcionesMcpHttp): ManejadorMcpHttp {
  const urlApi = o.urlApi.replace(/\/+$/, '');
  const permitirBearer = o.permitirBearer ?? true;
  const permitirUrlLegada = o.permitirUrlLegada ?? !permitirBearer;
  const origenes = new Set(o.origenes ?? ORIGENES_MCP_POR_DEFECTO);
  const maxSesiones = o.maxSesiones ?? 100;
  const porLlave = o.sesionesPorLlave ?? 3;
  const inactiva = o.sesionInactivaMs ?? 15 * 60_000;
  const maxCuerpo = o.maxCuerpo ?? 64 * 1024;
  const porIp = new Cubetas(o.solicitudesPorMinutoIp ?? 60);
  const porLlaveMinuto = new Cubetas(o.solicitudesPorMinutoLlave ?? 60);
  const porTenant = o.sesionesPorTenant ?? 3;
  const porIpSesiones = o.sesionesPorIp ?? 6;
  const rechazos = new Cubetas(o.rechazosPorMinutoIp ?? 10);
  const maxValidaciones = o.maxValidaciones ?? 32;
  const validacionesPorIp = o.validacionesPorIp ?? 4;
  const validacionTimeout = o.validacionTimeoutMs ?? 5_000;
  let validaciones = 0;
  const validacionesIp = new Map<string, { total: number; iniciales: number }>();
  const validacionesLlave = new Map<string, { total: number; invalidada: boolean }>();
  const presupuesto: PresupuestoEventos = { usados: 0, maximo: o.maxBytesEventos ?? 64 * 1024 * 1024 };
  const maxBytesSesion = o.maxBytesEventosSesion ?? 1024 * 1024;
  const fetchApi = o.fetch ?? fetch;
  const registrar = o.registrar ?? console.error;
  // Cada entrada ocupa cupo desde la reserva, aunque el SDK aún no haya publicado la sesión.
  const sesiones = new Map<string, Sesion>();
  let cerrado = false;

  const cerrarSesion = async (id: string) => {
    const s = sesiones.get(id);
    if (!s) return;
    sesiones.delete(id);
    s.eventos.liberar();
    await s.transporte.close().catch(() => undefined);
  };
  const vencida = (s: Sesion, ahora: number) => ahora - s.ultimoUso >= inactiva;
  const limpiarVencidas = () => {
    const ahora = Date.now();
    for (const [id, s] of sesiones) if (vencida(s, ahora)) void cerrarSesion(id);
  };
  const barrido = setInterval(limpiarVencidas, Math.min(60_000, Math.max(1000, Math.floor(inactiva / 2))));
  barrido.unref();

  /**
   * La llave de la solicitud: del token de la ruta (si la ruta legada está activa) o de `Authorization: Bearer`.
   * `porToken` dice si vino de un token `fhnmcp_`, que puede ir en una URL y solo puede ser de una llave de caja.
   */
  function llaveDe(req: IncomingMessage, ruta: string): { llave: string; porToken: boolean } {
    if (ruta !== '/mcp') {
      if (!permitirUrlLegada) throw new ErrorHttp(404, 'Ruta no encontrada.');
      const m = /^\/mcp\/([^/]+)$/.exec(ruta);
      // Otra ruta bajo /mcp/ (p. ej. /mcp/<token>/x) no existe: no se responde como si faltara la llave.
      if (!m) throw new ErrorHttp(404, 'No existe esta URL del MCP. Revisa que la copiaste completa.');
      if (req.headers.authorization !== undefined) throw new ErrorHttp(400, 'Usa una sola credencial por solicitud.');
      let token: string;
      try {
        token = decodeURIComponent(m[1]!);
      } catch {
        token = '';
      }
      const llave = llaveDeTokenMcp(token);
      // Un token que no tiene la forma se responde como una ruta inexistente: no se distingue de un error de tipeo.
      if (!llave) throw new ErrorHttp(404, 'No existe esta URL del MCP. Revisa que la copiaste completa.');
      return { llave, porToken: true };
    }
    if (!permitirBearer) {
      throw new ErrorHttp(404, permitirUrlLegada ? 'Ruta no encontrada. Usa la URL del MCP con tu token (/mcp/<token>).' : 'Ruta no encontrada.');
    }
    const auth = String(req.headers.authorization ?? '');
    const credencial = /^bearer +(\S+)$/i.exec(auth.trim())?.[1] ?? '';
    const llave = esLlaveApi(credencial) ? credencial : llaveDeTokenMcp(credencial);
    if (!llave) {
      throw new ErrorHttp(401, permitirUrlLegada
        ? 'Falta la llave: usa la URL del MCP con tu token (/mcp/<token>) o la cabecera Authorization: Bearer con tu llave de factura-hn.'
        : 'Falta la llave: usa la cabecera Authorization: Bearer en /mcp.');
    }
    return { llave, porToken: !esLlaveApi(credencial) };
  }

  /**
   * Comprueba la llave y el alcance en la API antes de abrir o usar una sesión. Una denegación invalida también
   * las comprobaciones de la misma llave que ya estaban en curso. Un token `fhnmcp_` (`porToken`) solo vale si es de
   * una llave de caja: la URL puede filtrarse, así que no puede anular ni administrar.
   */
  async function validarLlave(llave: string, huella: string, ip: string, direccion: string, inicial: boolean, porToken: boolean) {
    const enVuelo = validacionesIp.get(ip) ?? { total: 0, iniciales: 0 };
    const espera = inicial ? rechazos.espera(ip, enVuelo.iniciales) : 0;
    if (espera) throw new ErrorHttp(429, 'Demasiadas llaves o URL del MCP no válidas desde tu dirección. Espera y reintenta.', -32000, { 'retry-after': String(espera) });
    if (enVuelo.total >= validacionesPorIp || validaciones >= maxValidaciones) {
      throw new ErrorHttp(429, 'Demasiadas llaves por validar a la vez. Espera y reintenta.', -32000, { 'retry-after': '1' });
    }
    validaciones++;
    enVuelo.total++;
    if (inicial) enVuelo.iniciales++;
    validacionesIp.set(ip, enVuelo);
    const vigencia = validacionesLlave.get(huella) ?? { total: 0, invalidada: false };
    vigencia.total++;
    validacionesLlave.set(huella, vigencia);
    let datos: SesionApi;
    try {
      const signal = AbortSignal.timeout(validacionTimeout);
      datos = await crearCliente({ url: urlApi, llave, fetch: fetchConCliente(fetchApi, direccion, signal) }).sesion();
      signal.throwIfAborted();
      if (typeof datos?.tenant !== 'string' || !datos.tenant) throw new Error('Respuesta de sesión no válida.');
    } catch (e) {
      if (e instanceof ErrorFacturaHN && (e.estado === 401 || e.estado === 403)) {
        vigencia.invalidada = true;
        retirarLlave(huella);
        if (inicial) rechazos.tomar(ip);
        throw new ErrorHttp(401, e.codigo === 'ENTORNO_VENCIDO'
          ? 'La API no acepta esta URL del MCP: el entorno de prueba venció.'
          : 'La API no acepta esta llave o esta URL del MCP.');
      }
      if (e instanceof ErrorFacturaHN && (e.estado === 429 || e.estado === 503)) {
        throw new ErrorHttp(e.estado, 'La API no atiende por ahora. Espera y reintenta.', -32000, { 'retry-after': '30' });
      }
      throw new ErrorHttp(502, 'No se pudo conectar con la API de factura-hn. Reintenta en unos segundos.');
    } finally {
      validaciones--;
      if (inicial) enVuelo.iniciales--;
      if (--enVuelo.total === 0) validacionesIp.delete(ip);
      if (--vigencia.total === 0) validacionesLlave.delete(huella);
    }
    // Una caja sin punto de emisión no llega a operar: la API la rechaza (CAJA_SIN_PUNTO).
    if (porToken && rolYCaja(datos).rol !== 'caja') {
      // Si la llave cambió de rol con una sesión abierta, la sesión también se retira.
      vigencia.invalidada = true;
      retirarLlave(huella);
      throw new ErrorHttp(
        403,
        'Esta URL del MCP es de una llave admin, y la URL del MCP solo puede ser de una llave de caja (no anula ni administra). ' +
          'Revócala y crea otra con: factura-hn-api llave crear <tenant> --rol caja --caja 000-001 --mcp',
      );
    }
    return { datos, vigencia };
  }

  function reservarSesion(id: string, nueva: Sesion): void {
    const sinCupo = () => new ErrorHttp(503, 'El servidor MCP tiene demasiadas sesiones abiertas. Reintenta en unos minutos.', -32000, { 'retry-after': '60' });
    if (cerrado) throw sinCupo();
    limpiarVencidas();
    const abiertas = [...sesiones].sort(([, a], [, b]) => a.ultimoUso - b.ultimoUso);
    const reemplazos = new Set<string>();
    const hacerLugar = (coincide: (s: Sesion) => boolean, cupo: number) => {
      const delCupo = abiertas.filter(([id, s]) => !reemplazos.has(id) && coincide(s));
      const necesarias = delCupo.length - cupo + 1;
      if (necesarias <= 0) return true;
      const elegibles = delCupo.filter(([, s]) => s.inicializada && s.tenant === nueva.tenant);
      if (elegibles.length < necesarias) return false;
      for (const [id] of elegibles.slice(0, necesarias)) reemplazos.add(id);
      return true;
    };
    if (!hacerLugar((s) => s.huella === nueva.huella, porLlave) || !hacerLugar((s) => s.tenant === nueva.tenant, porTenant)) throw sinCupo();
    if (!hacerLugar((s) => s.ip === nueva.ip, porIpSesiones)) {
      throw new ErrorHttp(429, 'Demasiadas sesiones desde tu dirección. Cierra una sesión o espera y reintenta.', -32000, { 'retry-after': '60' });
    }
    if (sesiones.size - reemplazos.size >= maxSesiones) throw sinCupo();
    // No hay esperas entre comprobar todos los cupos, retirar las víctimas y ocupar su lugar.
    for (const reemplazo of reemplazos) void cerrarSesion(reemplazo);
    sesiones.set(id, nueva);
  }

  async function iniciarSesion(req: IncomingMessage, res: ServerResponse, cuerpo: unknown, llave: string, huella: string, datos: SesionApi, ip: string, direccion: string): Promise<void> {
    const id = randomUUID();
    // Una llave de caja emite en su caja; el punto del servidor es solo el de las llaves sin caja.
    const { rol, caja } = rolYCaja(datos);
    const punto = caja ?? { establecimiento: o.establecimiento ?? '000', puntoEmision: o.puntoEmision ?? '001' };
    const backend = new BackendApi({ url: urlApi, llave, ...punto, rol, fetch: fetchConCliente(fetchApi, direccion) });
    const servidor = crearServidorMCP(backend, {
      maxResultado: o.maxResultado ?? 64 * 1024, permitirEmisionesSinConfirmacion: o.permitirEmisionesSinConfirmacion, remoto: true,
    });
    const eventos = new EventosEnMemoria(presupuesto, 200, maxBytesSesion);
    const quitar = () => {
      sesiones.delete(id);
      eventos.liberar();
    };
    const transporte: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      eventStore: eventos,
      maxRequestBodySize: maxCuerpo,
      onsessionclosed: quitar,
    });
    transporte.onclose = quitar;
    const nueva: Sesion = {
      transporte, eventos, huella, tenant: datos.tenant, alcance: alcanceDe(datos), ip, ultimoUso: Date.now(), inicializada: false,
    };
    reservarSesion(id, nueva);
    try {
      await servidor.connect(transporte);
      if (sesiones.get(id) !== nueva) throw sinSesion();
      if (res.destroyed) return;
      await transporte.handleRequest(req, res, cuerpo);
      if (transporte.sessionId && res.statusCode === 200) {
        await finished(res, { cleanup: true });
        nueva.inicializada = sesiones.get(id) === nueva;
      }
    } finally {
      if (!nueva.inicializada) await cerrarSesion(id);
    }
  }

  const sinSesion = () => new ErrorHttp(404, 'La sesión no existe o venció. Inicia una nueva.', -32001);

  function buscarSesion(id: string, huella: string): Sesion {
    const s = sesiones.get(id);
    if (!s || s.huella !== huella) throw sinSesion();
    if (vencida(s, Date.now())) {
      void cerrarSesion(id);
      throw sinSesion();
    }
    if (!s.transporte.sessionId) throw sinSesion();
    return s;
  }

  function retirarLlave(huella: string): void {
    for (const [id, s] of sesiones) if (s.huella === huella) void cerrarSesion(id);
  }

  async function atender(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ruta = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (ruta === '/salud' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, version: versionPaquete() ?? '0.0.0' }));
      return;
    }
    if (ruta !== '/mcp' && !ruta.startsWith('/mcp/')) throw new ErrorHttp(404, 'Ruta no encontrada.');
    const direccion = direccionDelCliente(req, o.proxiesDeConfianza, o.cabeceraIpCliente, o.redesIpCliente);
    const ip = agrupar(direccion);
    const espera = porIp.tomar(ip);
    if (espera) throw new ErrorHttp(429, 'Demasiadas solicitudes desde tu dirección. Espera y reintenta.', -32000, { 'retry-after': String(espera) });
    // Protección contra DNS rebinding: un navegador manda Origin; solo los orígenes conocidos.
    const origen = req.headers.origin;
    if (origen !== undefined && !origenes.has(origen)) throw new ErrorHttp(403, 'Origen no permitido.');
    if (!['POST', 'GET', 'DELETE'].includes(req.method ?? '')) {
      throw new ErrorHttp(405, 'Método no permitido: usa POST, GET o DELETE.', -32000, { allow: 'POST, GET, DELETE' });
    }

    const { llave, porToken } = llaveDe(req, ruta);
    // El transporte necesita la ruta del recurso, nunca el token legado ni la consulta.
    req.url = '/mcp';
    const huella = createHash('sha256').update(llave).digest('hex');
    const esperaLlave = porLlaveMinuto.tomar(huella);
    if (esperaLlave) throw new ErrorHttp(429, 'Demasiadas solicitudes con esta llave. Espera y reintenta.', -32000, { 'retry-after': String(esperaLlave) });

    const idSesion = req.headers['mcp-session-id'];
    const cuerpoTexto = req.method === 'POST' ? await leerCuerpo(req, maxCuerpo) : undefined;
    let cuerpo: unknown;
    if (cuerpoTexto !== undefined) {
      try {
        cuerpo = JSON.parse(cuerpoTexto);
      } catch {
        throw new ErrorHttp(400, 'El cuerpo no es JSON válido.', -32700);
      }
      // Varios mensajes en un arreglo multiplicarían una solicitud (y su respuesta) sin pasar por los límites; la
      // versión 2025-06-18 del protocolo ya no los admite.
      if (Array.isArray(cuerpo)) {
        throw new ErrorHttp(400, 'Manda un mensaje JSON-RPC por solicitud: este servidor no acepta varios en un arreglo.', -32600);
      }
    }

    if (typeof idSesion === 'string' && idSesion) {
      const s = buscarSesion(idSesion, huella);
      const { datos, vigencia } = await validarLlave(llave, huella, ip, direccion, false, porToken);
      if (vigencia.invalidada || buscarSesion(idSesion, huella) !== s) throw sinSesion();
      if (s.alcance !== alcanceDe(datos)) {
        vigencia.invalidada = true;
        retirarLlave(huella);
        throw sinSesion();
      }
      if (res.destroyed) return;
      s.ultimoUso = Date.now();
      await s.transporte.handleRequest(req, res, cuerpo);
      return;
    }
    if (req.method !== 'POST' || !isInitializeRequest(cuerpo)) {
      throw new ErrorHttp(400, 'Falta la cabecera Mcp-Session-Id: inicia la sesión con initialize.');
    }
    const accept = req.headers.accept ?? '';
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      throw new ErrorHttp(406, 'Acepta application/json y text/event-stream para iniciar la sesión.');
    }
    if (!isJsonContentType(req.headers['content-type'] ?? null)) {
      throw new ErrorHttp(415, 'Envía el cuerpo de initialize como application/json.');
    }
    const { datos, vigencia } = await validarLlave(llave, huella, ip, direccion, true, porToken);
    if (vigencia.invalidada) throw new ErrorHttp(401, 'La API no acepta esta llave o esta URL del MCP.');
    if (!res.destroyed) await iniciarSesion(req, res, cuerpo, llave, huella, datos, ip, direccion);
  }

  return {
    async manejar(req, res) {
      try {
        await atender(req, res);
      } catch (e) {
        if (e instanceof ErrorHttp) responderError(res, e.estado, e.message, e.codigo, e.cabeceras);
        else {
          // Un error de Node o del transporte puede incluir la URL o las cabeceras completas.
          registrar('MCP remoto: error interno');
          responderError(res, 500, 'Error interno del servidor MCP.', -32603);
        }
      }
    },
    sesiones: () => [...sesiones.values()].filter((s) => s.inicializada).length,
    async cerrar() {
      cerrado = true;
      clearInterval(barrido);
      await Promise.all([...sesiones.keys()].map(cerrarSesion));
    },
  };
}

/** Arranca el servidor HTTP del MCP remoto. Devuelve su dirección y cómo cerrarlo. */
export async function servirMcpHttp(o: OpcionesMcpHttp & { puerto?: number; host?: string }): Promise<{ url: string; servidor: Server; cerrar: () => Promise<void> }> {
  const m = crearManejadorMcpHttp(o);
  const servidor = createServer((req, res) => void m.manejar(req, res));
  // Un cliente lento no retiene la conexión: las cabeceras y el cuerpo deben llegar en 30 s. No corta las respuestas
  // largas (los flujos SSE, que llevan su propio latido cada 15 s), solo la recepción de la solicitud.
  servidor.headersTimeout = 20_000;
  servidor.requestTimeout = 30_000;
  await new Promise<void>((r) => servidor.listen(o.puerto ?? 8788, o.host ?? '0.0.0.0', r));
  const dir = servidor.address();
  const puerto = typeof dir === 'object' && dir ? dir.port : o.puerto;
  return {
    url: `http://${o.host && o.host !== '0.0.0.0' ? o.host : '127.0.0.1'}:${puerto}`,
    servidor,
    async cerrar() {
      await m.cerrar();
      servidor.closeAllConnections();
      await new Promise<void>((r) => servidor.close(() => r()));
    },
  };
}

/**
 * Línea del log al arrancar el MCP remoto: el puerto y qué rutas acepta. No lleva la dirección de la API ni la de
 * escucha (el log puede terminar en un sistema de terceros).
 */
export function lineaArranqueHttp(o: { puerto: number; permitirBearer?: boolean; permitirUrlLegada?: boolean }): string {
  const bearer = o.permitirBearer ?? true;
  const legada = o.permitirUrlLegada ?? !bearer;
  const rutas = bearer
    ? legada ? 'rutas /mcp (Bearer) y /mcp/<token> (URL legada)' : 'ruta /mcp (Bearer)'
    : legada ? 'ruta /mcp/<token> (solo URL)' : 'sin rutas del MCP (revisa FHN_MCP_SOLO_URL y FHN_MCP_URL_LEGADA)';
  return `factura-hn MCP remoto: escucha en el puerto ${o.puerto}, ${rutas}.`;
}

/** Lee la configuración del MCP remoto de las variables de entorno (ver el README). */
export function opcionesMcpHttpDesdeEntorno(env: NodeJS.ProcessEnv): OpcionesMcpHttp & { puerto: number; host: string } {
  if (!env.FHN_API_URL) throw new Error('Falta FHN_API_URL: la URL de la API de factura-hn a la que llama el MCP remoto.');
  const entero = (nombre: string, defecto: number, min: number, max: number) => {
    const t = env[nombre]?.trim();
    if (!t) return defecto;
    if (!/^\d{1,9}$/.test(t) || Number(t) < min || Number(t) > max) throw new Error(`${nombre} debe ser un número entero entre ${min} y ${max} (no "${t}").`);
    return Number(t);
  };
  const proxiesTexto = (env.FHN_PROXIES_DE_CONFIANZA ?? '').trim();
  let proxies: number | string[] = 0;
  if (/^\d{1,2}$/.test(proxiesTexto)) proxies = Number(proxiesTexto);
  else if (proxiesTexto) {
    proxies = proxiesTexto.split(',').map((s) => s.trim()).filter(Boolean);
    if (proxies.some((p) => isIP(p.replace(/^\[|\]$/g, '')) === 0)) {
      throw new Error(`FHN_PROXIES_DE_CONFIANZA debe ser un número de proxies o una lista de direcciones IP (no "${proxiesTexto}").`);
    }
  }
  const cabecera = env.FHN_IP_CLIENTE_CABECERA?.trim().toLowerCase() || undefined;
  if (cabecera && !/^[a-z0-9-]{1,64}$/.test(cabecera)) throw new Error('FHN_IP_CLIENTE_CABECERA debe ser el nombre de una cabecera, p. ej. X-Real-IP.');
  const redesIpCliente = leerRedesIpCliente(env.FHN_IP_CLIENTE_REDES);
  if (cabecera && !redesIpCliente.length) {
    console.warn(
      `AVISO: FHN_IP_CLIENTE_CABECERA=${cabecera} sin FHN_IP_CLIENTE_REDES: la cabecera se ignora y la ` +
        'dirección del cliente es la del socket (todos los visitantes detrás del proxy comparten cupo).',
    );
  }
  const origenes = env.FHN_MCP_ORIGENES?.trim() ? env.FHN_MCP_ORIGENES.split(',').map((s) => s.trim()).filter(Boolean) : [...ORIGENES_MCP_POR_DEFECTO];
  if (origenes.some((x) => x === '*' || !/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(x))) {
    throw new Error('FHN_MCP_ORIGENES: cada origen va como https://sitio.ejemplo, sin ruta ni «*».');
  }
  return {
    urlApi: env.FHN_API_URL,
    puerto: entero('FHN_MCP_PUERTO', entero('PORT', 8788, 1, 65535), 1, 65535),
    host: env.FHN_MCP_HOST?.trim() || '0.0.0.0',
    establecimiento: env.FHN_ESTABLECIMIENTO || '000',
    puntoEmision: env.FHN_PUNTO || '001',
    proxiesDeConfianza: proxies,
    cabeceraIpCliente: cabecera,
    redesIpCliente,
    origenes,
    maxSesiones: entero('FHN_MCP_MAX_SESIONES', 100, 1, 100_000),
    sesionesPorLlave: entero('FHN_MCP_SESIONES_POR_LLAVE', 3, 1, 100),
    sesionesPorTenant: entero('FHN_MCP_SESIONES_POR_TENANT', 3, 1, 100),
    sesionesPorIp: entero('FHN_MCP_SESIONES_POR_IP', 6, 1, 1000),
    rechazosPorMinutoIp: entero('FHN_MCP_RECHAZOS_POR_MINUTO_IP', 10, 1, 10_000),
    maxValidaciones: entero('FHN_MCP_MAX_VALIDACIONES', 32, 1, 100_000),
    validacionesPorIp: entero('FHN_MCP_VALIDACIONES_POR_IP', 4, 1, 10_000),
    validacionTimeoutMs: entero('FHN_MCP_VALIDACION_TIMEOUT_MS', 5_000, 1, 60_000),
    maxBytesEventosSesion: entero('FHN_MCP_MAX_BYTES_EVENTOS_SESION', 1024 * 1024, 64 * 1024, 64 * 1024 * 1024),
    maxBytesEventos: entero('FHN_MCP_MAX_BYTES_EVENTOS', 64 * 1024 * 1024, 1024 * 1024, 1024 * 1024 * 1024),
    sesionInactivaMs: entero('FHN_MCP_SESION_INACTIVA_MIN', 15, 1, 24 * 60) * 60_000,
    solicitudesPorMinutoIp: entero('FHN_MCP_SOLICITUDES_POR_MINUTO_IP', 60, 1, 100_000),
    solicitudesPorMinutoLlave: entero('FHN_MCP_SOLICITUDES_POR_MINUTO', 60, 1, 100_000),
    maxCuerpo: entero('FHN_MCP_MAX_CUERPO', 64 * 1024, 1024, 4 * 1024 * 1024),
    maxResultado: entero('FHN_MCP_MAX_RESULTADO', 64 * 1024, 4 * 1024, 4 * 1024 * 1024),
    permitirBearer: env.FHN_MCP_SOLO_URL !== '1',
    permitirUrlLegada: env.FHN_MCP_URL_LEGADA === '1' || env.FHN_MCP_SOLO_URL === '1',
    permitirEmisionesSinConfirmacion: env.FHN_MCP_PERMITIR_EMISIONES_SIN_CONFIRMACION === '1',
  };
}
