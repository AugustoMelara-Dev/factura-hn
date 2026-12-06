/**
 * Banco de pruebas de las operaciones del SDK sobre un almacén real: emitir factura, nota de crédito, anulación,
 * consulta y PDF, más el rendimiento con varias cajas en paralelo.
 *
 *   pnpm --filter @factura-hn/api exec tsx bench/operaciones.ts <sqlite|postgres|memoria> [n=400] [semilla=1] [cajas=8]
 *
 * Postgres: FHN_PG_URL (por defecto la base de desarrollo de docker-compose.dev.yml). Cada corrida usa una base
 * `factura_hn_banco` y un tenant nuevo, con RLS y el rol de la aplicación, como la API.
 * Imprime una línea JSON por operación: mediana, p99 y operaciones por segundo.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { renderizarPDF } from '@factura-hn/pdf';
import { AlmacenPostgres } from '@factura-hn/postgres';
import { AlmacenSQLite } from '../../sqlite/dist/index.js';
import {
  AlmacenFiscalMemoria,
  anular,
  buscarDocumento,
  emitir,
  registrarAutorizacion,
  type AlmacenFiscal,
  type DocumentoEntrada,
  type DocumentoFiscal,
  type LineaEntrada,
} from 'factura-hn';
import { autorizacionDemo, EMISOR_DEMO } from 'factura-hn/demo';
import pg from 'pg';

const args = Object.fromEntries(process.argv.slice(3).map((a) => a.split('=') as [string, string]));
const tipoAlmacen = process.argv[2] ?? 'sqlite';
const N = Number(args.n ?? 400);
const SEMILLA = Number(args.semilla ?? 1);
const CAJAS = Number(args.cajas ?? 8);
const RELOJ = new Date('2026-12-01T15:00:00Z');
const reloj = () => RELOJ;

/** mulberry32: misma semilla, mismas ventas. */
function prng(semilla: number) {
  let a = semilla >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const azar = prng(SEMILLA);
const CLIENTE = { nombre: 'CLIENTE DE PRUEBA S. DE R.L.', rtn: '99990000000002' };
const TASAS = ['ISV15', 'ISV15', 'ISV18', 'EXENTO', 'GRAVADO0'] as const;
function venta(): DocumentoEntrada {
  const lineas: LineaEntrada[] = [];
  const k = 1 + Math.floor(azar() * 5);
  for (let i = 0; i < k; i++) {
    lineas.push({
      descripcion: `Producto ${i + 1}`,
      cantidad: String(1 + Math.floor(azar() * 3)),
      precioUnitario: (1 + Math.floor(azar() * 49_899) / 100).toFixed(2),
      isv: TASAS[Math.floor(azar() * TASAS.length)],
    });
  }
  return { emisor: { ...EMISOR_DEMO }, cliente: CLIENTE, lineas };
}

async function crearAlmacen(): Promise<{ almacen: AlmacenFiscal; cerrar: () => Promise<void> }> {
  if (tipoAlmacen === 'memoria') return { almacen: new AlmacenFiscalMemoria(), cerrar: async () => undefined };
  if (tipoAlmacen === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const dir = mkdtempSync(join(tmpdir(), 'fhn-banco-'));
    const db = new DatabaseSync(join(dir, 'fiscal.db'));
    return {
      almacen: new AlmacenSQLite(db),
      cerrar: async () => {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }
  const url = process.env.FHN_PG_URL ?? 'postgres://postgres@127.0.0.1:54329/postgres';
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const existe = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'factura_hn_banco'");
  if (!existe.rowCount) await admin.query('CREATE DATABASE factura_hn_banco');
  await admin.end();
  const u = new URL(url);
  u.pathname = '/factura_hn_banco';
  const pool = new pg.Pool({ connectionString: u.toString(), max: CAJAS + 2 });
  const base = new AlmacenPostgres(pool, { rol: 'fhn_banco_app' });
  await base.migrar({ rls: { rol: 'fhn_banco_app' } });
  return {
    almacen: base.paraTenant(`banco-${SEMILLA}-${process.pid}-${Date.now()}`),
    cerrar: () => pool.end(),
  };
}

function resumen(nombre: string, ms: number[], totalMs?: number) {
  const o = [...ms].sort((a, b) => a - b);
  const q = (p: number) => o[Math.min(o.length - 1, Math.floor(p * o.length))]!;
  const r = {
    almacen: tipoAlmacen,
    operacion: nombre,
    n: o.length,
    medianaMs: +q(0.5).toFixed(3),
    p99Ms: +q(0.99).toFixed(3),
    porSegundo: +(o.length / ((totalMs ?? o.reduce((s, x) => s + x, 0)) / 1000)).toFixed(1),
  };
  console.log(JSON.stringify(r));
  return r;
}

async function medir<T>(veces: number, fn: (i: number) => Promise<T>): Promise<number[]> {
  const ms: number[] = [];
  for (let i = 0; i < veces; i++) {
    const t = performance.now();
    await fn(i);
    ms.push(performance.now() - t);
  }
  return ms;
}

const { almacen, cerrar } = await crearAlmacen();
try {
  for (let caja = 1; caja <= CAJAS; caja++) {
    for (const tipo of ['01', '06'] as const) {
      await registrarAutorizacion(almacen, autorizacionDemo({ hoy: RELOJ, tipoDocumento: tipo, puntoEmision: caja }), { reloj });
    }
  }
  const config = (caja: number) => ({ almacen, establecimiento: '000', puntoEmision: caja, opciones: { reloj } });
  // Calentamiento (JIT, planes de consulta, conexiones).
  for (let i = 0; i < 30; i++) await emitir(venta(), config(CAJAS));

  const facturas: DocumentoFiscal[] = [];
  resumen('emitir', await medir(N, async () => facturas.push(await emitir(venta(), config(1)))));

  const notas = facturas.slice(0, Math.floor(N / 2));
  resumen('nota_credito', await medir(notas.length, async (i) => {
    const f = notas[i]!;
    const l = f.lineas[0]!;
    await emitir(
      {
        tipoDocumento: '06',
        emisor: { ...EMISOR_DEMO },
        cliente: CLIENTE,
        referencia: { cai: f.cai, numero: f.numero, fecha: f.fechaEmision },
        motivo: 'Devolución',
        lineas: [{ descripcion: l.descripcion, cantidad: '1', precioUnitario: String(l.precioUnitario), isv: l.isv }],
      } as DocumentoEntrada,
      config(1),
    );
  }));

  const sinNotas = facturas.slice(Math.floor(N / 2));
  resumen('anular', await medir(sinNotas.length, (i) => anular(sinNotas[i]!.numero, { almacen, motivo: 'Error de digitación', reloj })));

  resumen('consulta', await medir(N, (i) => buscarDocumento(almacen, facturas[i % facturas.length]!.numero)));

  resumen('pdf', await medir(Math.min(N, 200), (i) => renderizarPDF(facturas[i]!)));

  // Rendimiento: CAJAS cajas emiten a la vez, cada una en su serie.
  const porCaja = Math.max(10, Math.floor(N / CAJAS));
  const lat: number[] = [];
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: CAJAS }, async (_, k) => {
      for (let i = 0; i < porCaja; i++) {
        const t = performance.now();
        await emitir(venta(), config(k + 1));
        lat.push(performance.now() - t);
      }
    }),
  );
  resumen(`ventas_paralelo_${CAJAS}_cajas`, lat, performance.now() - t0);
} finally {
  await cerrar();
}
