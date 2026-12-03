/**
 * Banco de pruebas de la API REST de punta a punta (HTTP + Postgres con RLS): emitir factura, nota de crédito,
 * anulación, consulta y PDF, una solicitud a la vez, y emisiones en paralelo desde varias cajas.
 *
 *   pnpm --filter @factura-hn/api exec tsx bench/http.ts [n=300] [semilla=1] [cajas=8]
 *
 * Usa FHN_PG_URL (por defecto la base de desarrollo) y una base `factura_hn_banco_http`. La API corre en este mismo
 * proceso, sin límite de solicitudes por llave (se mide la emisión, no el limitador), con un tenant de prueba nuevo
 * y el CAI ficticio de factura-hn/demo.
 */
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { serve } from '@hono/node-server';
import { autorizacionDemo } from 'factura-hn/demo';
import pg from 'pg';
import { crearApp } from '../src/app';
import { migrarApi, ROL_POR_DEFECTO } from '../src/esquema';
import { crearTenant } from '../src/operador';
import { crearPool } from '../src/pool';
import { CofreSecretos } from '../src/webhooks';

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=') as [string, string]));
const N = Number(args.n ?? 300);
const SEMILLA = Number(args.semilla ?? 1);
const CAJAS = Number(args.cajas ?? 8);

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
const venta = () => ({
  documento: {
    cliente: CLIENTE,
    lineas: Array.from({ length: 1 + Math.floor(azar() * 5) }, (_, i) => ({
      descripcion: `Producto ${i + 1}`,
      cantidad: String(1 + Math.floor(azar() * 3)),
      precioUnitario: (1 + Math.floor(azar() * 49_899) / 100).toFixed(2),
      isv: TASAS[Math.floor(azar() * TASAS.length)],
    })),
  },
});

// contar=1: cuántas consultas manda cada operación a Postgres (y cuáles).
const conteo = new Map<string, number>();
let contando = false;
if (args.contar) {
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...a: unknown[]) {
    if (contando) {
      const texto = typeof a[0] === 'string' ? a[0] : String((a[0] as { text?: string })?.text ?? '?');
      const k = texto.replace(/\s+/g, ' ').slice(0, 90);
      conteo.set(k, (conteo.get(k) ?? 0) + 1);
    }
    return (original as (...x: unknown[]) => unknown).apply(this, a);
  } as typeof original;
}
async function contar(nombre: string, veces: number, fn: (i: number) => Promise<unknown>) {
  conteo.clear();
  contando = true;
  for (let i = 0; i < veces; i++) await fn(i);
  contando = false;
  const total = [...conteo.values()].reduce((s, x) => s + x, 0);
  console.log(JSON.stringify({ operacion: nombre, consultasPorOperacion: total / veces }));
  for (const [k, v] of [...conteo].sort((x, y) => y[1] - x[1])) console.log(`   ${(v / veces).toFixed(2)}  ${k}`);
}

const url = process.env.FHN_PG_URL ?? 'postgres://postgres@127.0.0.1:54329/postgres';
const admin = new pg.Client({ connectionString: url });
await admin.connect();
if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname = 'factura_hn_banco_http'")).rowCount) {
  await admin.query('CREATE DATABASE factura_hn_banco_http');
}
await admin.end();
const u = new URL(url);
u.pathname = '/factura_hn_banco_http';
const pool = crearPool(u.toString(), CAJAS + 12);
await migrarApi(pool, ROL_POR_DEFECTO);
const app = crearApp({
  pool,
  modo: 'local',
  rol: ROL_POR_DEFECTO,
  cofre: new CofreSecretos(randomBytes(32).toString('base64')),
  limiteSolicitudes: { porSegundo: 1_000_000, rafaga: 1_000_000 },
  limiteTenantSolicitudes: { porSegundo: 1_000_000, rafaga: 1_000_000 },
  registrar: (m, e) => console.error(m, e instanceof Error ? e.message : (e ?? '')),
});
const servidor = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
await new Promise((r) => servidor.once('listening', r));
const BASE = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;

const tenant = `banco-${SEMILLA}-${Date.now().toString(36)}`;
const { llaveAdmin } = await crearTenant(pool, { tenant, nombre: tenant, modo: 'prueba' });
async function pedir(metodo: string, ruta: string, cuerpo?: unknown, cabeceras: Record<string, string> = {}) {
  const r = await fetch(`${BASE}${ruta}`, {
    method: metodo,
    headers: { authorization: `Bearer ${llaveAdmin}`, 'content-type': 'application/json', ...cabeceras },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
  const tipo = r.headers.get('content-type') ?? '';
  const datos = tipo.includes('json') ? ((await r.json()) as Record<string, any>) : await r.arrayBuffer();
  if (r.status >= 300) throw new Error(`${metodo} ${ruta}: ${r.status} ${JSON.stringify(datos)}`);
  return datos as Record<string, any>;
}

function resumen(nombre: string, ms: number[], totalMs?: number) {
  const o = [...ms].sort((a, b) => a - b);
  const q = (p: number) => o[Math.min(o.length - 1, Math.floor(p * o.length))]!;
  console.log(JSON.stringify({
    almacen: 'http+postgres',
    operacion: nombre,
    n: o.length,
    medianaMs: +q(0.5).toFixed(3),
    p99Ms: +q(0.99).toFixed(3),
    porSegundo: +(o.length / ((totalMs ?? o.reduce((s, x) => s + x, 0)) / 1000)).toFixed(1),
  }));
}
async function medir(veces: number, fn: (i: number) => Promise<unknown>) {
  const ms: number[] = [];
  for (let i = 0; i < veces; i++) {
    const t = performance.now();
    await fn(i);
    ms.push(performance.now() - t);
  }
  return ms;
}

let clave = 0;
const idem = () => ({ 'idempotency-key': `banco-${SEMILLA}-${++clave}` });
try {
  await pedir('POST', '/v1/emisores', {
    rtn: '99990000000001', razonSocial: 'NEGOCIO DE PRUEBA S. DE R.L.', nombreComercial: 'Negocio de Prueba',
    direccionCasaMatriz: 'Ciudad Ejemplo', direccionEstablecimiento: 'Ciudad Ejemplo', telefono: '0000-0003', correo: 'banco@ejemplo.example',
  });
  for (let caja = 1; caja <= CAJAS; caja++) {
    for (const tipo of ['01', '06'] as const) await pedir('POST', '/v1/autorizaciones', autorizacionDemo({ tipoDocumento: tipo, puntoEmision: caja }));
  }
  const emitirEn = (caja: number) => pedir('POST', '/v1/documentos', { establecimiento: '000', puntoEmision: String(caja).padStart(3, '0'), ...venta() }, idem());
  for (let i = 0; i < 30; i++) await emitirEn(CAJAS);

  if (args.contar) {
    const fs: Array<{ numero: string; cai: string; fechaEmision: string; lineas: Array<{ descripcion: string; precioUnitario: number; isv: string }> }> = [];
    await contar('emitir', 10, async () => fs.push((await emitirEn(1)).documento));
    await contar('nota_credito', 5, (i) => pedir('POST', '/v1/documentos', {
      establecimiento: '000', puntoEmision: '001',
      documento: { tipoDocumento: '06', cliente: CLIENTE, motivo: 'Devolución', referencia: { cai: fs[i]!.cai, numero: fs[i]!.numero, fecha: fs[i]!.fechaEmision },
        lineas: [{ descripcion: 'Producto 1', cantidad: '1', precioUnitario: '1.00', isv: fs[i]!.lineas[0]!.isv }] },
    }, idem()));
    await contar('anular', 5, (i) => pedir('POST', `/v1/documentos/${fs[i + 5]!.numero}/anular`, { motivo: 'Error' }));
    await contar('consulta', 10, (i) => pedir('GET', `/v1/documentos/${fs[i]!.numero}`));
    await contar('pdf', 10, (i) => pedir('GET', `/v1/documentos/${fs[i]!.numero}.pdf`));
    process.exit(0);
  }
  const facturas: Array<{ numero: string; cai: string; fechaEmision: string; lineas: Array<{ descripcion: string; precioUnitario: number; isv: string }> }> = [];
  resumen('emitir', await medir(N, async () => facturas.push((await emitirEn(1)).documento)));
  const notas = facturas.slice(0, Math.floor(N / 2));
  resumen('nota_credito', await medir(notas.length, (i) => {
    const f = notas[i]!;
    const l = f.lineas[0]!;
    return pedir('POST', '/v1/documentos', {
      establecimiento: '000', puntoEmision: '001',
      documento: {
        tipoDocumento: '06', cliente: CLIENTE, motivo: 'Devolución',
        referencia: { cai: f.cai, numero: f.numero, fecha: f.fechaEmision },
        lineas: [{ descripcion: l.descripcion, cantidad: '1', precioUnitario: String(l.precioUnitario), isv: l.isv }],
      },
    }, idem());
  }));
  const sinNotas = facturas.slice(Math.floor(N / 2));
  resumen('anular', await medir(sinNotas.length, (i) => pedir('POST', `/v1/documentos/${sinNotas[i]!.numero}/anular`, { motivo: 'Error de digitación' })));
  resumen('consulta', await medir(N, (i) => pedir('GET', `/v1/documentos/${facturas[i % facturas.length]!.numero}`)));
  resumen('pdf', await medir(Math.min(N, 200), (i) => pedir('GET', `/v1/documentos/${facturas[i]!.numero}.pdf`)));

  const porCaja = Math.max(10, Math.floor(N / CAJAS));
  const lat: number[] = [];
  const t0 = performance.now();
  await Promise.all(Array.from({ length: CAJAS }, async (_, k) => {
    for (let i = 0; i < porCaja; i++) {
      const t = performance.now();
      await emitirEn(k + 1);
      lat.push(performance.now() - t);
    }
  }));
  resumen(`ventas_paralelo_${CAJAS}_cajas`, lat, performance.now() - t0);
} finally {
  servidor.close();
  await pool.end();
}
