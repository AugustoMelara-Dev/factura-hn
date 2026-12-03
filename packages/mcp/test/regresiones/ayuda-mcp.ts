/**
 * Ayuda de las pruebas de regresión del MCP. Funciona con la versión de hoy y con las de los commits anteriores a
 * cada corrección: el `BackendLocal` viejo recibía `almacen` (y `claves`) y el de hoy recibe `db`; se le pasan los
 * dos y cada versión toma lo suyo. Los resultados de `emitir` se leen en las dos formas (`DocumentoFiscal` antes,
 * `{ documento, repetido }` hoy). Solo datos ficticios: RTN 9999…, CAI `DEMO00-NO-VALIDO-…`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { AlmacenSQLite } from '@factura-hn/sqlite';
import { registrarAutorizacion } from 'factura-hn';
import * as mcp from '../../src';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
export type Base = InstanceType<typeof DatabaseSync>;

/** Reloj fijo: las autorizaciones de prueba vencen el 2027-10-31. */
export const RELOJ = () => new Date('2026-11-24T15:00:00Z');

export const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};

export const autorizacion = (tipoDocumento: '01' | '06' | '07', puntoEmision = '001') => ({
  cai: `DEMO00-NO-VALIDO-0000-0000-0000-${tipoDocumento}`, prueba: true, tipoDocumento, establecimiento: '000', puntoEmision,
  rangoInicial: 1, rangoFinal: 5000, fechaLimiteEmision: '2027-10-31',
});

export const baseEnArchivo = (): Base => new DatabaseSync(join(mkdtempSync(join(tmpdir(), 'fhn-reg-mcp-')), 'factura.db'));

type Mcp = Record<string, unknown>;
const m = mcp as unknown as Mcp;

/** `BackendLocal` sobre una base SQLite en archivo, con las autorizaciones 01 y 06 de prueba ya registradas. */
export async function backendLocal(o: { db?: Base; punto?: string; claves?: boolean; registrar?: boolean } = {}) {
  const db = o.db ?? baseEnArchivo();
  const almacen = new AlmacenSQLite(db);
  const clavesSQLite = m.clavesSQLite as ((db: Base) => unknown) | undefined;
  const Backend = m.BackendLocal as new (o: Record<string, unknown>) => mcp.Backend;
  const backend = new Backend({
    db, almacen, claves: o.claves === false ? undefined : clavesSQLite?.(db),
    emisor: EMISOR, establecimiento: '000', puntoEmision: o.punto ?? '001', reloj: RELOJ,
  });
  if (o.registrar !== false) {
    for (const t of ['01', '06'] as const) {
      try {
        await registrarAutorizacion(almacen, autorizacion(t, o.punto ?? '001'));
      } catch {
        // Ya registrada en esta base (otra instancia del backend sobre la misma base).
      }
    }
  }
  return { backend, db, almacen };
}

/** El documento de un resultado de `emitir`, en la forma vieja (el documento) o la de hoy (`{ documento }`). */
export function documentoDe(r: unknown): { numero: string; estado: string } {
  const x = r as { documento?: { numero: string; estado: string }; numero?: string; estado?: string };
  return (x.documento ?? x) as { numero: string; estado: string };
}

export interface Llamada {
  error: boolean;
  /** true si la llamada terminó en error de protocolo (excepción) en vez de un resultado con `isError`. */
  protocolo: boolean;
  texto: string;
  datos: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- structuredContent varía entre versiones
}

/**
 * Cliente MCP por InMemoryTransport. Ofrece elicitación y la acepta marcando la casilla (`confirmar: true`), salvo
 * que se pida otra respuesta (`rechazar`, `cancelar`, `desmarcar`: acepta sin marcar) o `sin` (un cliente sin
 * elicitación); `mensajes` guarda lo que el usuario vio en cada confirmación.
 */
export type Confirmacion = 'aceptar' | 'rechazar' | 'cancelar' | 'desmarcar' | 'sin';

export async function conectar(
  backend: mcp.Backend,
  o: { confirmacion?: Confirmacion; opciones?: Record<string, unknown>; alPedir?: (mensaje: string) => void } = {},
) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const confirmacion = o.confirmacion ?? 'aceptar';
  const cliente = new Client({ name: 'prueba', version: '1.0.0' }, confirmacion === 'sin' ? {} : { capabilities: { elicitation: { form: {} } } });
  const mensajes: string[] = [];
  if (confirmacion !== 'sin') {
    cliente.setRequestHandler(ElicitRequestSchema, async (req) => {
      mensajes.push(String(req.params.message));
      o.alPedir?.(String(req.params.message));
      if (confirmacion === 'rechazar') return { action: 'decline' };
      if (confirmacion === 'cancelar') return { action: 'cancel' };
      return { action: 'accept', content: { confirmar: confirmacion === 'aceptar' } };
    });
  }
  const crear = m.crearServidorMCP as (b: mcp.Backend, o?: Record<string, unknown>) => { connect(t: unknown): Promise<void> };
  await Promise.all([crear(backend, o.opciones ?? {}).connect(a), cliente.connect(b)]);
  const llamar = async (name: string, args: Record<string, unknown> = {}, opciones?: { signal?: AbortSignal }): Promise<Llamada> => {
    try {
      const r = (await cliente.callTool({ name, arguments: args }, undefined, opciones)) as { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: unknown };
      return { error: Boolean(r.isError), protocolo: false, texto: r.content.map((c) => c.text ?? '').join('\n'), datos: r.structuredContent };
    } catch (e) {
      return { error: true, protocolo: true, texto: e instanceof Error ? e.message : String(e), datos: undefined };
    }
  };
  return { cliente, llamar, mensajes };
}

/**
 * Compila el ejecutable (src/cli.ts) aparte, sin tocar dist/, dentro de node_modules del paquete para que resuelva
 * sus dependencias como el de dist/. Devuelve la ruta de cli.js y cómo borrarlo.
 */
export function compilarCli(): { cli: string; borrar: () => void } {
  const paquete = fileURLToPath(new URL('../..', import.meta.url));
  const raiz = fileURLToPath(new URL('../../../../', import.meta.url));
  const salida = join(paquete, 'node_modules', '.cache', `dist-regresion-${randomUUID().slice(0, 8)}`);
  execFileSync(process.execPath, [join(raiz, 'node_modules', 'tsup', 'dist', 'cli-default.js'), 'src/index.ts', 'src/cli.ts', '--format', 'esm', '--target', 'node22', '--out-dir', salida], { cwd: paquete, stdio: 'pipe' });
  return { cli: join(salida, 'cli.js'), borrar: () => rmSync(salida, { recursive: true, force: true }) };
}

/** Corre el ejecutable sin entrada y devuelve su código de salida y stderr (con plazo: un servidor que espera no cuelga la prueba). */
export function correrCli(cli: string, o: { env?: Record<string, string>; args?: string[]; cwd?: string; preload?: string } = {}) {
  const r = spawnSync(process.execPath, [...(o.preload ? ['--import', pathToFileURL(o.preload).href] : []), cli, ...(o.args ?? [])], {
    cwd: o.cwd, env: { ...process.env, FHN_API_URL: '', FHN_LLAVE: '', FHN_SQLITE: '', FHN_EMISOR: '', ...o.env }, input: '', encoding: 'utf8', timeout: 20_000,
  });
  return { codigo: r.status, stderr: r.stderr ?? '' };
}
