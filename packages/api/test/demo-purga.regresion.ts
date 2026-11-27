import assert from 'node:assert/strict';
import { setTimeout as esperar } from 'node:timers/promises';
import { autorizacionDemo } from 'factura-hn/demo';
import { TABLAS_FISCALES } from '@factura-hn/postgres';
import type pg from 'pg';
import { crearApp } from '../src/app';
import { configDemo } from '../src/demo';
import { TABLAS_API_FORZADAS, TABLAS_API_SIN_FORZAR } from '../src/esquema';
import { CofreSecretos } from '../src/webhooks';

/** Ejecuta la misma regresión desde Vitest o desde un PostgreSQL aislado. */
export async function verificarEscrituraDurantePurga(pool: pg.Pool, rol: string): Promise<number> {
  // Anterior a los relojes sintéticos del resto de las pruebas de demo. La API sigue viendo el entorno vigente.
  const reloj = new Date('1050-03-01T15:00:00Z');
  const app = crearApp({
    pool, rol, modo: 'demo', reloj: () => reloj, demo: configDemo(),
    cofre: new CofreSecretos(Buffer.alloc(32, 13).toString('base64')),
  });
  const alta = await app.request('/v1/demo/entornos', { method: 'POST' });
  assert.equal(alta.status, 201);
  const { llave, entorno }: { llave: string; entorno: { id: string; expira: string } } = await alta.json();
  const headers = { authorization: `Bearer ${llave}` };
  // Calienta el último uso para que el middleware no intente actualizar la llave bloqueada por la purga.
  assert.equal((await app.request('/v1/sesion', { headers })).status, 200);

  const purga = await pool.connect();
  let escritura: Promise<Response> | undefined;
  try {
    await purga.query('BEGIN');
    await purga.query("SELECT set_config('role', $1, true), set_config('factura_hn.tenant', $2, true)", [rol, entorno.id]);
    const buscarEntorno = () => purga.query('SELECT 1 FROM api_demo_entornos WHERE tenant = $1', [entorno.id]);
    assert.equal((await buscarEntorno()).rowCount, 1);
    const { rows: [pid] } = await purga.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const { rows: [borrado] } = await purga.query<{ cantidad: number }>(
      'SELECT fhn_api_purgar_demo($1, 100) AS cantidad', [entorno.expira],
    );
    assert.ok(borrado && borrado.cantidad > 0);
    assert.equal((await buscarEntorno()).rowCount, 0);

    escritura = Promise.resolve(app.request('/v1/autorizaciones', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(autorizacionDemo({ hoy: reloj, puntoEmision: '002', renovacion: true })),
    }));

    // No se confirma la purga hasta que el escritor esté esperando su candado. El reloj de la aplicación
    // no cambia: la escritura debe rechazarse porque el entorno ya no existe al entrar en la transacción.
    let esperando = false;
    const plazo = performance.now() + 2_500;
    while (!esperando && performance.now() < plazo) {
      const { rows } = await pool.query<{ esperando: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_stat_activity
           WHERE wait_event = 'advisory' AND $1 = ANY(pg_blocking_pids(pid))
             AND query LIKE 'SELECT pg_advisory_xact_lock%fhn-api-demo-life:%'
         ) AS esperando`, [pid!.pid],
      );
      esperando = rows[0]!.esperando;
      if (!esperando) await esperar(15);
    }
    assert.equal(esperando, true, 'La escritura admitida debe esperar el candado de la purga.');
    await purga.query('COMMIT');
    const respuesta = await escritura;
    assert.equal(respuesta.status, 401);
    assert.equal((await respuesta.json() as { error: { codigo: string } }).error.codigo, 'ENTORNO_VENCIDO');
    for (const cabecera of ['FacturaHN-Modo', 'RateLimit', 'RateLimit-Policy']) {
      assert.equal(respuesta.headers.has(cabecera), false);
    }

    await purga.query('BEGIN');
    await purga.query("SELECT set_config('factura_hn.tenant', $1, true)", [entorno.id]);
    const tablas = [...TABLAS_FISCALES, ...TABLAS_API_FORZADAS, ...TABLAS_API_SIN_FORZAR, 'api_tenants_indice'];
    const { rows } = await purga.query<{ tabla: string; filas: number }>(
      tablas.map((tabla) => `SELECT '${tabla}' AS tabla, count(*)::int AS filas FROM ${tabla} WHERE tenant = $1`).join(' UNION ALL '),
      [entorno.id],
    );
    assert.deepEqual(rows.filter(({ filas }) => filas !== 0), [], 'La purga no debe dejar filas huérfanas.');
    return tablas.length;
  } finally {
    try {
      await purga.query('ROLLBACK');
    } finally {
      purga.release();
      await escritura?.catch(() => undefined);
    }
  }
}
