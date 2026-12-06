// Prueba de actualización (ver README.md): `node fase.mjs preparar`, luego `crear` con los paquetes publicados y
// `actualizar` con los de este repositorio, sobre la misma base de PostgreSQL y el mismo archivo SQLite.
import { createRequire } from 'node:module';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { anular, buscarDocumento, emitir, eventosAuditoria, fechaHonduras, registrarAutorizacion } from 'factura-hn';
import * as PG from '@factura-hn/postgres';
import * as SQ from '@factura-hn/sqlite';

const require = createRequire(import.meta.url);
const fase = process.argv[2];
const URL_PG = process.env.URL_PG ?? 'postgres://postgres@127.0.0.1:54329/fhn_act_sdk';
const ROL = 'fhn_act_app';
const versiones = {
  'factura-hn': require('factura-hn/package.json').version,
  postgres: require('@factura-hn/postgres/package.json').version,
  sqlite: require('@factura-hn/sqlite/package.json').version,
  esquemaPostgres: PG.VERSION_ESQUEMA_POSTGRES,
  esquemaSqlite: SQ.VERSION_ESQUEMA_SQLITE,
};
console.log(fase, JSON.stringify(versiones));

const EMISOR = {
  rtn: '99990000000001',
  razonSocial: 'Inversiones Ejemplo S. de R.L.',
  nombreComercial: 'Pulpería La Bendición',
  direccionCasaMatriz: 'Barrio El Centro, Ciudad Ejemplo',
  direccionEstablecimiento: 'Barrio El Centro, Ciudad Ejemplo',
  telefono: '0000-0001',
  correo: 'ventas@ejemplo.example',
};
const CLIENTE = { nombre: 'Ferretería Pérez', rtn: '99990000000002' };
const CAJA = { establecimiento: '000', puntoEmision: '001' };

if (fase === 'preparar') {
  // Base nueva: la misma conexión, en la base `postgres`.
  const url = new URL(URL_PG);
  const nombre = url.pathname.slice(1);
  if (!/^fhn_[a-z0-9_]+$/.test(nombre)) throw new Error(`La base de la prueba debe llamarse fhn_…: ${nombre}`);
  url.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${nombre}`);
  await admin.query(`CREATE DATABASE ${nombre}`);
  await admin.end();
  for (const f of ['act.db', 'act.db-wal', 'act.db-shm', 'foto.json']) rmSync(f, { force: true });
  process.exit(0);
}

const pool = new pg.Pool({ connectionString: URL_PG, max: 4 });
const base = new PG.AlmacenPostgres(pool);
const db = new DatabaseSync('act.db');
const almacenes = () => ({
  'pg:A': new PG.AlmacenPostgres(pool, { tenant: 'tenant-a', rol: ROL }),
  'pg:B': new PG.AlmacenPostgres(pool, { tenant: 'tenant-b', rol: ROL }),
  sqlite: new SQ.AlmacenSQLite(db),
});

let fallos = 0;
const comprobar = (ok, texto, detalle) => {
  if (!ok) fallos++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${texto}${detalle !== undefined ? `  ${typeof detalle === 'string' ? detalle : JSON.stringify(detalle)}` : ''}`);
};

const lineas = (i) => [
  { descripcion: `Arroz 5 lb #${i}`, cantidad: 1 + (i % 4), precioUnitario: (89.5 + i).toFixed(2) },
  ...(i % 3 === 0 ? [{ descripcion: 'Cerveza lata', cantidad: 6, precioUnitario: '32.00', isv: 'ISV18' }] : []),
  ...(i % 5 === 0 ? [{ descripcion: 'Frijoles exentos', cantidad: 2, precioUnitario: '41.25', isv: 'EXENTO' }] : []),
];
const emitirFactura = (almacen, i) =>
  emitir({ emisor: EMISOR, ...(i % 2 ? { cliente: CLIENTE } : {}), preciosIncluyenISV: true, lineas: lineas(i) }, { almacen, ...CAJA });
const emitirNota = (almacen, factura, monto, motivo) =>
  emitir(
    {
      tipoDocumento: '06',
      emisor: EMISOR,
      cliente: CLIENTE,
      preciosIncluyenISV: true,
      lineas: [{ descripcion: 'Devolución', cantidad: 1, precioUnitario: monto }],
      referencia: { cai: factura.cai, numero: factura.numero, fecha: factura.fechaEmision },
      motivo,
    },
    { almacen, ...CAJA },
  );

async function foto(almacen) {
  return almacen.transaccion(async (tx) => {
    const docs = (await tx.documentos({})).sort((a, b) => a.numero.localeCompare(b.numero));
    const series = {};
    for (const id of ['000-001-01', '000-001-06']) series[id] = { estado: await tx.bloquearSerie(id), autorizaciones: await tx.autorizaciones(id) };
    return { docs, series, eventos: await tx.eventos({}) };
  });
}

async function crear() {
  await base.migrar({ rls: { rol: ROL } });
  const salida = {};
  for (const [nombre, almacen] of Object.entries(almacenes())) {
    const limite = fechaHonduras(new Date(Date.now() + 180 * 86_400_000));
    await registrarAutorizacion(almacen, { cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', prueba: true, tipoDocumento: '01', ...CAJA, rangoInicial: 1, rangoFinal: 5000, fechaLimiteEmision: limite });
    await registrarAutorizacion(almacen, { cai: 'DEMO00-NO-VALIDO-0000-0000-0000-06', prueba: true, tipoDocumento: '06', ...CAJA, rangoInicial: 1, rangoFinal: 5000, fechaLimiteEmision: limite });
    const facturas = [];
    for (let i = 1; i <= 30; i++) facturas.push(await emitirFactura(almacen, i));
    // Notas parciales: dos contra la factura 2, una contra la 3 y la 4, dos contra la 6.
    for (const [f, monto] of [[2, '20.00'], [2, '15.00'], [3, '10.00'], [4, '30.00'], [6, '5.00'], [6, '7.50']]) await emitirNota(almacen, facturas[f - 1], monto, `Devolución parcial de ${facturas[f - 1].numero}`);
    for (const f of [10, 11, 12, 13]) await anular(facturas[f - 1].numero, { almacen, motivo: 'Error en el precio' });
    salida[nombre] = await foto(almacen);
    console.log(nombre, 'documentos', salida[nombre].docs.length, 'eventos', salida[nombre].eventos.length);
  }
  const migraciones = (await pool.query('SELECT clave FROM fhn_migraciones ORDER BY clave')).rows.map((r) => r.clave);
  writeFileSync('foto.json', JSON.stringify({ versiones, migraciones, almacenes: salida }, null, 1));
  console.log('migraciones', migraciones.join(', '));
}

async function actualizar() {
  const antes = JSON.parse(readFileSync('foto.json', 'utf8'));
  comprobar(antes.versiones.esquemaPostgres < versiones.esquemaPostgres && antes.versiones.esquemaSqlite < versiones.esquemaSqlite, 'la versión de los esquemas sube', `${antes.versiones.esquemaPostgres}→${versiones.esquemaPostgres}, ${antes.versiones.esquemaSqlite}→${versiones.esquemaSqlite}`);

  // Arranque normal de la aplicación: migrar() en Postgres; SQLite migra al abrir el almacén.
  await base.migrar({ rls: { rol: ROL } });
  const migraciones = (await pool.query('SELECT clave FROM fhn_migraciones ORDER BY clave')).rows.map((r) => r.clave);
  comprobar(migraciones.includes(`esquema-v${versiones.esquemaPostgres}`) && migraciones.includes(`rls-${ROL}-v${versiones.esquemaPostgres}`), 'Postgres: migración aplicada al arrancar', migraciones.join(', '));
  const columna = await pool.query("SELECT is_generated FROM information_schema.columns WHERE table_name='fhn_documentos' AND column_name='referencia'");
  const indices = (await pool.query("SELECT indexname FROM pg_indexes WHERE tablename='fhn_documentos' ORDER BY 1")).rows.map((r) => r.indexname);
  comprobar(columna.rows[0]?.is_generated === 'ALWAYS' && indices.includes('fhn_documentos_referencia_numero') && indices.includes('fhn_documentos_serie_emitidos') && !indices.includes('fhn_documentos_referencia'), 'Postgres: columna referencia e índices nuevos', indices.join(', '));
  const sinReferencia = await pool.query("SELECT count(*)::int AS n FROM fhn_documentos WHERE datos->'referencia'->>'numero' IS DISTINCT FROM referencia");
  comprobar(sinReferencia.rows[0].n === 0, 'Postgres: la columna referencia de los documentos viejos coincide con su JSON', `${sinReferencia.rows[0].n} distintos`);
  // Una segunda llamada (otra réplica que arranca) no vuelve a aplicar nada.
  await base.migrar({ rls: { rol: ROL } });
  const migraciones2 = (await pool.query('SELECT clave FROM fhn_migraciones ORDER BY clave')).rows.map((r) => r.clave);
  comprobar(isDeepStrictEqual(migraciones, migraciones2), 'Postgres: migrar() otra vez no cambia nada');

  const alm = almacenes();
  const indicesSqlite = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='fhn_documentos' ORDER BY 1").all().map((r) => r.name);
  comprobar(indicesSqlite.includes('fhn_documentos_serie_emitidos'), 'SQLite: migración aplicada al abrir', indicesSqlite.join(', '));

  for (const [nombre, almacen] of Object.entries(alm)) {
    const previo = antes.almacenes[nombre];
    const ahora = await foto(almacen);
    comprobar(ahora.docs.length === previo.docs.length, `${nombre}: mismos documentos`, `${previo.docs.length} → ${ahora.docs.length}`);
    const distintos = previo.docs.filter((d, i) => !isDeepStrictEqual(JSON.parse(JSON.stringify(ahora.docs[i])), d)).map((d) => d.numero);
    comprobar(distintos.length === 0, `${nombre}: cada documento se relee idéntico`, distintos.join(', ') || undefined);
    comprobar(isDeepStrictEqual(JSON.parse(JSON.stringify(ahora.series)), previo.series), `${nombre}: estado de las series y autorizaciones iguales`);
    comprobar(isDeepStrictEqual(JSON.parse(JSON.stringify(ahora.eventos)), previo.eventos), `${nombre}: bitácora igual`, `${ahora.eventos.length} eventos`);
    let iguales = 0;
    for (const d of previo.docs) if (isDeepStrictEqual(JSON.parse(JSON.stringify(await buscarDocumento(almacen, d.numero))), d)) iguales++;
    comprobar(iguales === previo.docs.length, `${nombre}: buscarDocumento devuelve cada documento igual`, `${iguales}/${previo.docs.length}`);

    // Seguir emitiendo: el correlativo continúa en último + 1, sin huecos ni repetidos.
    const facturasViejas = previo.docs.filter((d) => d.numero.startsWith('000-001-01-'));
    const ultimo = Math.max(...facturasViejas.map((d) => Number(d.numero.slice(-8))));
    const nuevas = [];
    for (let i = 31; i <= 40; i++) nuevas.push(await emitirFactura(almacen, i));
    comprobar(nuevas.every((d, k) => Number(d.numero.slice(-8)) === ultimo + 1 + k), `${nombre}: correlativos continúan`, `${ultimo} → ${nuevas.map((d) => d.numero.slice(-8)).join(',')}`);

    // Nota contra una factura vieja con notas parciales viejas: el saldo cuenta las notas anteriores.
    const f2 = facturasViejas.find((d) => d.numero.endsWith('00000002'));
    const notasF2 = previo.docs.filter((d) => d.referencia?.numero === f2.numero);
    const saldo = Math.round((f2.totales.total - notasF2.reduce((s, n) => s + n.totales.total, 0)) * 100) / 100;
    let rechazo = null;
    try {
      await emitirNota(almacen, f2, (saldo + 0.01).toFixed(2), 'Excede el saldo');
    } catch (e) {
      rechazo = e.errores?.[0]?.codigo ?? e.message;
    }
    comprobar(rechazo === 'NOTA_SUPERA_ORIGINAL', `${nombre}: nota por encima del saldo de una factura vieja se rechaza`, `saldo ${saldo}, ${notasF2.length} notas viejas, ${rechazo}`);
    const nota = await emitirNota(almacen, f2, '100.00', 'Devolución dentro del saldo');
    comprobar(nota.totales.total === 100, `${nombre}: nota dentro del saldo de una factura vieja se emite`, nota.numero);
    const notasViejas = previo.docs.filter((d) => d.numero.startsWith('000-001-06-'));
    const ultimaNota = Math.max(...notasViejas.map((d) => Number(d.numero.slice(-8))));
    comprobar(Number(nota.numero.slice(-8)) === ultimaNota + 1, `${nombre}: correlativo de notas continúa`, `${ultimaNota} → ${nota.numero.slice(-8)}`);

    // Anular una factura vieja; una ya anulada no cambia.
    const f20 = facturasViejas.find((d) => d.numero.endsWith('00000020'));
    const anulada = await anular(f20.numero, { almacen, motivo: 'Error en el cliente' });
    comprobar(anulada.estado === 'ANULADO', `${nombre}: anular una factura vieja`, f20.numero);
    const f10 = previo.docs.find((d) => d.numero.endsWith('01-00000010'));
    let reanular = null;
    try {
      await anular(f10.numero, { almacen, motivo: 'Otra vez' });
    } catch (e) {
      reanular = e.errores?.[0]?.codigo ?? e.code ?? e.message;
    }
    const f10ahora = JSON.parse(JSON.stringify(await buscarDocumento(almacen, f10.numero)));
    comprobar(reanular !== null && isDeepStrictEqual(f10ahora, f10), `${nombre}: una factura anulada antes no cambia`, reanular);
    // El saldo nuevo cuenta las notas viejas y la nueva.
    let sinSaldo = null;
    try {
      await emitirNota(almacen, f2, (saldo - 100 + 0.01).toFixed(2), 'Excede el saldo nuevo');
    } catch (e) {
      sinSaldo = e.errores?.[0]?.codigo ?? e.message;
    }
    comprobar(sinSaldo === 'NOTA_SUPERA_ORIGINAL', `${nombre}: el saldo nuevo cuenta las notas viejas y la nueva`, `${(saldo - 100).toFixed(2)} disponible, ${sinSaldo}`);
    const final = await foto(almacen);
    const numeros = final.docs.filter((d) => d.numero.startsWith('000-001-01-')).map((d) => Number(d.numero.slice(-8))).sort((a, b) => a - b);
    comprobar(numeros.every((n, k) => n === k + 1), `${nombre}: facturas 1..${numeros.length} sin huecos ni repetidos`);
    comprobar((await eventosAuditoria(almacen)).length > previo.eventos.length, `${nombre}: la bitácora sigue creciendo`);
  }

  // Aislamiento: con el rol de la aplicación y el tenant B, ninguna fila de A es visible.
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${ROL}`);
    await c.query("SELECT set_config('factura_hn.tenant', 'tenant-b', true)");
    const r = await c.query("SELECT count(*) FILTER (WHERE tenant = 'tenant-a')::int AS de_a, count(*)::int AS total FROM fhn_documentos");
    const totalB = (await pool.query("SELECT count(*)::int AS n FROM fhn_documentos WHERE tenant = 'tenant-b'")).rows[0].n;
    comprobar(r.rows[0].de_a === 0 && r.rows[0].total === totalB, 'Postgres: el tenant B no ve filas de A', r.rows[0]);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }

  console.log(fallos === 0 ? 'RESULTADO: todo bien' : `RESULTADO: ${fallos} fallos`);
  process.exitCode = fallos ? 1 : 0;
}

try {
  if (fase === 'crear') await crear();
  else if (fase === 'actualizar') await actualizar();
  else throw new Error('uso: node fase.mjs crear|actualizar');
} finally {
  await pool.end();
  db.close();
}
