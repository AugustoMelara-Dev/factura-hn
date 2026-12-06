/**
 * Apoyo de las pruebas de regresión de la API que necesitan una base propia (arranque del servidor, reinicios de
 * Postgres) o un servidor HTTP de verdad. Solo usa lo que existe en todas las versiones de la API que se prueban.
 */
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import pg from 'pg';

/** Crea una base vacía en el servidor de `FHN_PG_URL`; `borrar` la elimina con sus conexiones. */
export async function baseTemporal(): Promise<{ url: string; borrar: () => Promise<void> }> {
  const admin = process.env.FHN_PG_URL!;
  const nombre = `fhn_rt_${randomBytes(5).toString('hex')}`;
  const sql = async (q: string) => {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    try {
      await c.query(q);
    } finally {
      await c.end();
    }
  };
  await sql(`CREATE DATABASE ${nombre}`);
  const u = new URL(admin);
  u.pathname = `/${nombre}`;
  const borrar = async () => {
    // `pool.end()` resuelve antes de que se cierren los sockets; si `FORCE` corta una conexión que se está cerrando,
    // su error llega a un cliente que el pool ya soltó, sin manejador. Se espera a que cierren y luego se fuerza.
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    try {
      for (let i = 0; i < 20; i++) {
        const r = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [nombre]);
        if (r.rows[0]!.n === 0) break;
        await new Promise((listo) => setTimeout(listo, 100));
      }
      await c.query(`DROP DATABASE IF EXISTS ${nombre} WITH (FORCE)`);
    } finally {
      await c.end();
    }
  };
  return { url: u.toString(), borrar };
}

/** Un puerto TCP libre en 127.0.0.1. */
export async function puertoLibre(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const puerto = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return puerto;
}

/**
 * Un proxy TCP hacia el Postgres de `url` que empieza a aceptar conexiones `retrasoMs` después de crearse: antes,
 * cada conexión da ECONNREFUSED, como un Postgres que todavía no arrancó. Devuelve la URL a través del proxy.
 */
export async function postgresQueArrancaTarde(url: string, retrasoMs: number): Promise<{ url: string; cerrar: () => Promise<void> }> {
  const destino = new URL(url);
  const puerto = await puertoLibre();
  const sockets = new Set<net.Socket>();
  const servidor = net.createServer((entrante) => {
    const saliente = net.connect(Number(destino.port || 5432), destino.hostname);
    sockets.add(entrante).add(saliente);
    entrante.pipe(saliente).pipe(entrante);
    const cerrar = () => {
      entrante.destroy();
      saliente.destroy();
    };
    entrante.on('error', cerrar).on('close', cerrar);
    saliente.on('error', cerrar).on('close', cerrar);
  });
  const temporizador = setTimeout(() => servidor.listen(puerto, '127.0.0.1'), retrasoMs);
  const viaProxy = new URL(url);
  viaProxy.hostname = '127.0.0.1';
  viaProxy.port = String(puerto);
  return {
    url: viaProxy.toString(),
    cerrar: async () => {
      clearTimeout(temporizador);
      for (const s of sockets) s.destroy();
      if (servidor.listening) await new Promise<void>((r) => servidor.close(() => r()));
    },
  };
}

/** Fecha AAAA-MM-DD dentro de `dias` días. */
export const fechaDentroDe = (dias: number): string => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10);

/** Espera hasta que `condicion` sea verdadera o pase `maxMs`; devuelve si se cumplió. */
export async function esperarQue(condicion: () => boolean | Promise<boolean>, maxMs: number, pasoMs = 50): Promise<boolean> {
  const fin = Date.now() + maxMs;
  for (;;) {
    if (await condicion()) return true;
    if (Date.now() >= fin) return false;
    await new Promise((r) => setTimeout(r, pasoMs));
  }
}
