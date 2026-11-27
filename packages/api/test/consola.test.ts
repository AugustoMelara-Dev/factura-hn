/**
 * Consola del operador: ayuda, errores de uso en español con código 1, y `demo llave` contra PostgreSQL real.
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { crearApp } from '../src/app';
import { ejecutarConsola } from '../src/consola';
import { iniciarLocal, TENANT_DEMO } from '../src/operador';
import { arrancar } from '../src/servidor';
import { migrarApi, VERSION_ESQUEMA_API } from '../src/esquema';
import { cerrarPool, cliente, EMISOR, poolPrueba, ROL, URL_PG } from './ayuda';

const conBase = describe.skipIf(!URL_PG);
afterAll(cerrarPool);

async function correr(args: string[], env: NodeJS.ProcessEnv = {}) {
  const log: string[] = [];
  const error: string[] = [];
  const codigo = await ejecutarConsola(args, { env, salida: { log: (t) => log.push(t), error: (t) => error.push(t) } });
  return { codigo, log: log.join('\n'), error: error.join('\n') };
}

describe('consola: ayuda y uso', () => {
  it('ayuda, --help y -h listan los comandos con código 0', async () => {
    for (const a of [['ayuda'], ['--help'], ['-h']]) {
      const r = await correr(a);
      expect(r.codigo).toBe(0);
      for (const c of ['migrar', 'tenant crear', 'llave crear', 'demo llave', 'openapi']) expect(r.log).toContain(c);
    }
  });

  it('ayuda de un subcomando, también con --help', async () => {
    const a = await correr(['ayuda', 'llave', 'crear']);
    expect(a.codigo).toBe(0);
    expect(a.log).toContain('Uso: node packages/api/dist/cli.js llave crear <tenant> --rol admin|caja');
    const b = await correr(['demo', 'llave', '--help']);
    expect(b.log).toContain('Uso: node packages/api/dist/cli.js demo llave');
  });

  it('usa FHN_CONSOLA para mostrar cómo se invoca', async () => {
    const r = await correr(['ayuda'], { FHN_CONSOLA: 'docker compose exec api factura-hn-api' });
    expect(r.log).toContain('Uso: docker compose exec api factura-hn-api <comando>');
  });

  it('sin comando, comando desconocido u opciones mal puestas: error en español y código 1, sin tocar la base', async () => {
    expect((await correr([])).codigo).toBe(1);
    const desconocido = await correr(['borrar', 'todo']);
    expect(desconocido).toMatchObject({ codigo: 1, error: expect.stringContaining('Error: no existe el comando «borrar todo»') });
    for (const [args, mensaje] of [
      [['llave', 'crear', 'local'], '--rol debe ser admin o caja'],
      [['llave', 'crear', 'local', '--rol', 'caja'], '--caja 000-001'],
      [['llave', 'crear', 'local', '--rol', 'caja', '--caja', '1-1'], 'establecimiento-punto'],
      [['llave', 'crear'], 'Falta <tenant>'],
      [['llave', 'crear', 'local', '--rol'], 'Falta el valor de --rol'],
      [['tenant', 'crear', 'x', '--limite', 'mil'], '--limite debe ser un número'],
      [['tenant', 'crear', 'x', '--color', 'azul'], 'Opción desconocida: --color'],
      [['migrar', 'ya'], 'Sobra el argumento «ya»'],
      [['demo', 'llave', '--rol', 'jefe'], '--rol debe ser admin o caja'],
    ] as const) {
      const r = await correr([...args]);
      expect(r.codigo, args.join(' ')).toBe(1);
      expect(r.error, args.join(' ')).toContain(mensaje);
      expect(r.error, args.join(' ')).toContain('Uso: node packages/api/dist/cli.js');
    }
    expect(await correr(['migrar'])).toMatchObject({ codigo: 1, error: expect.stringContaining('FHN_MIGRAR_URL') });
  });

  it('«tenant crear» se niega en modo local o sin FHN_MODO, sin tocar la base', async () => {
    for (const env of [{}, { FHN_MODO: 'local' }]) {
      const r = await correr(['tenant', 'crear', 'otro-negocio'], { ...env, DATABASE_URL: 'postgres://nadie@127.0.0.1:1/x' });
      expect(r.codigo).toBe(1);
      expect(r.error).toContain('No se crea «otro-negocio»: el modo local es para un solo negocio');
      expect(r.error).toContain('FHN_MODO=alojado');
      expect(r.error).not.toContain('no se pudo conectar');
    }
  });

  it('openapi imprime la especificación sin base', async () => {
    const r = await correr(['openapi']);
    expect(r.codigo).toBe(0);
    expect(JSON.parse(r.log).paths['/v1/sesion']).toBeDefined();
  });

  it('el servidor rechaza un FHN_PROXIES_DE_CONFIANZA que no es un número', async () => {
    await expect(arrancar({ DATABASE_URL: 'postgres://nadie@127.0.0.1:1/x', FHN_PROXIES_DE_CONFIANZA: 'uno' })).rejects.toThrow(/FHN_PROXIES_DE_CONFIANZA/);
  });

  it('«migrar» detecta una clave de cifrado inválida antes de conectarse', async () => {
    const r = await correr(['migrar'], { DATABASE_URL: 'postgres://nadie@127.0.0.1:1/x', FHN_CLAVE_CIFRADO: 'corta' });
    expect(r).toMatchObject({ codigo: 1, error: expect.stringContaining('FHN_CLAVE_CIFRADO debe ser de 32 bytes') });
  });

  it('«migrar --preparar-local» rechaza otros modos y el mismo LOGIN para las dos conexiones', async () => {
    const url = 'postgres://nadie@127.0.0.1:1/x';
    for (const FHN_MODO of ['alojado', 'demo']) {
      const r = await correr(['migrar', '--preparar-local'], { DATABASE_URL: url, FHN_MODO });
      expect(r).toMatchObject({ codigo: 1, error: expect.stringContaining('solo se usa con FHN_MODO=local') });
    }
    const r = await correr(['migrar', '--preparar-local'], { DATABASE_URL: url, FHN_MIGRAR_URL: url });
    expect(r).toMatchObject({ codigo: 1, error: expect.stringContaining('deben usar roles distintos') });
  });
});

conBase('consola: preparar el negocio', () => {
  it('prepara el tenant local sin generar llaves y permite reintentar', async () => {
    const p = await poolPrueba();
    const esquema = `prueba_local_${randomBytes(4).toString('hex')}`;
    await p.query(`CREATE SCHEMA ${esquema}`);
    const u = new URL(URL_PG!);
    u.searchParams.set('options', `-c search_path=${esquema}`);
    const env = { FHN_MIGRAR_URL: u.toString(), FHN_ROL: ROL, FHN_MODO: 'local' };
    try {
      expect((await correr(['migrar'], env)).codigo).toBe(0);
      expect((await p.query(`SELECT tenant FROM ${esquema}.api_tenants`)).rows).toEqual([]);
      await p.query(`INSERT INTO ${esquema}.api_tenants (tenant, nombre) VALUES ('externo', 'Otro negocio')`);
      expect(await correr(['migrar', '--preparar-local'], env)).toMatchObject({
        codigo: 1, error: expect.stringContaining('tenants de otros negocios'),
      });
      await p.query(`UPDATE ${esquema}.api_tenants SET activo = false WHERE tenant = 'externo'`);
      for (let i = 0; i < 2; i++) {
        const r = await correr(['migrar', '--preparar-local'], env);
        expect(r).toEqual({ codigo: 0, log: 'Esquema al día. Instalación local preparada.', error: '' });
      }
      expect((await p.query(`SELECT tenant, modo FROM ${esquema}.api_tenants WHERE tenant = 'local'`)).rows)
        .toEqual([{ tenant: 'local', modo: 'produccion' }]);
      expect((await p.query(`SELECT tenant FROM ${esquema}.api_bitacora WHERE accion = 'tenant.creado'`)).rows)
        .toEqual([{ tenant: 'local' }]);
      expect((await p.query(`SELECT tenant FROM ${esquema}.api_llaves`)).rows).toEqual([]);
      expect(await correr(['llave', 'crear', 'local', '--rol', 'admin'], env)).toMatchObject({
        codigo: 0, log: expect.stringContaining('fhn_live_'),
      });
    } finally {
      await p.query(`DROP SCHEMA ${esquema} CASCADE`);
    }
  });
});

conBase('consola: demo llave', () => {
  it('crea una llave de caja del demo que emite, con el aviso de CAI ficticio', async () => {
    const pool = await poolPrueba();
    await iniciarLocal(pool, { demo: true, rol: ROL });
    const env = { DATABASE_URL: URL_PG, FHN_ROL: ROL };
    const r = await correr(['demo', 'llave'], env);
    expect(r.codigo).toBe(0);
    expect(r.log).toContain('CAI FICTICIO · DOCUMENTO DE PRUEBA — SIN VALOR FISCAL');
    const llave = /Llave de caja \(para emitir\): (fhn_\S+)/.exec(r.log)?.[1];
    expect(llave).toBeDefined();
    const app = crearApp({ pool, modo: 'local', rol: ROL, registrar: () => undefined });
    const { sesion } = (await (await cliente(app, llave!)('GET', '/v1/sesion')).json()) as { sesion: Record<string, any> };
    expect(sesion).toMatchObject({ tenant: TENANT_DEMO, demo: true, llave: { rol: 'caja', establecimiento: '000', puntoEmision: '001' } });

    // --solo-llave: la llave sola en la salida estándar; el aviso, en la de errores.
    const sola = await correr(['demo', 'llave', '--solo-llave'], env);
    expect(sola.codigo).toBe(0);
    expect(sola.log).toMatch(/^fhn_test_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    expect(sola.error).toContain('CAI FICTICIO');
    expect(sola.error).toContain('caja 000-001');

    // La llave admin no está atada a un punto: el aviso no dice 000-001.
    const admin = await correr(['demo', 'llave', '--rol', 'admin'], env);
    expect(admin.codigo).toBe(0);
    expect(admin.log).toContain('Llave admin del demo:');
    expect(admin.log).not.toContain('000-001');
    const adminSola = await correr(['demo', 'llave', '--rol', 'admin', '--solo-llave'], env);
    expect(adminSola.error).toContain('tenant «demo»');
    expect(adminSola.error).not.toContain('000-001');
  });

  it('«tenant crear» no acepta los nombres reservados local y demo', async () => {
    const env = { DATABASE_URL: URL_PG, FHN_ROL: ROL };
    for (const nombre of ['demo', 'local']) {
      const r = await correr(['tenant', 'crear', nombre], env);
      expect(r.codigo).toBe(1);
      expect(r.error).toMatch(/reservado/);
    }
  });

  it('«demo llave» se niega si el tenant demo no es el de demostración', async () => {
    const p = await poolPrueba();
    const esquema = `prueba_demo_${randomBytes(4).toString('hex')}`;
    await p.query(`CREATE SCHEMA ${esquema}`);
    const u = new URL(URL_PG!);
    u.searchParams.set('options', `-c search_path=${esquema}`);
    const propio = new pg.Pool({ connectionString: u.toString(), max: 2 });
    try {
      await migrarApi(propio, ROL);
      // Un tenant real que se llama «demo» (p. ej. creado antes de reservar el nombre), con su propio emisor.
      await propio.query("INSERT INTO api_tenants (tenant, nombre) VALUES ('demo', 'Negocio real')");
      await propio.query("INSERT INTO api_emisores (tenant, datos) VALUES ('demo', $1)", [JSON.stringify({ ...EMISOR, rtn: '99990000000002' })]);
      const r = await correr(['demo', 'llave'], { DATABASE_URL: u.toString(), FHN_ROL: ROL });
      expect(r.codigo).toBe(1);
      expect(r.error).toMatch(/no es el de demostración/);
      expect((await propio.query("SELECT count(*)::int AS n FROM api_llaves WHERE tenant = 'demo'")).rows[0].n).toBe(0);
    } finally {
      await propio.end();
      await p.query(`DROP SCHEMA ${esquema} CASCADE`);
    }
  });
});

conBase('consola: migración demo', () => {
  it('acepta una base vacía y upgrades demo; rechaza una base de negocio antes de migrarla o recifrarla', async () => {
    const p = await poolPrueba();
    const esquema = `prueba_demo_${randomBytes(4).toString('hex')}`;
    await p.query(`CREATE SCHEMA ${esquema}`);
    const u = new URL(URL_PG!);
    u.searchParams.set('options', `-c search_path=${esquema}`);
    const propio = new pg.Pool({ connectionString: u.toString(), max: 2 });
    const env = {
      DATABASE_URL: u.toString(), FHN_ROL: ROL, FHN_MODO: 'demo', FHN_CLAVE_CIFRADO: Buffer.alloc(32, 7).toString('base64'),
      FHN_PROXIES_DE_CONFIANZA: '0', FHN_DEMO_SECRETO: 'x'.repeat(32),
    };
    const migracion = `api-v${VERSION_ESQUEMA_API}-${ROL}`;
    try {
      expect(await correr(['migrar'], env)).toMatchObject({ codigo: 0, log: expect.stringContaining('La base es solo de la demostración') });
      await propio.query(`INSERT INTO api_tenants (tenant, nombre, modo) VALUES ('d-demo', 'Demo', 'prueba');
                          INSERT INTO api_demo_entornos (tenant, creado, expira, origen) VALUES ('d-demo', now(), now() + interval '1 day', repeat('0', 32));
                          ALTER TABLE api_llaves DROP COLUMN solo_mcp;
                          INSERT INTO api_llaves (prefijo, tenant, hash, rol, nombre)
                          VALUES ('000000000001', 'd-demo', ''::bytea, 'admin', 'MCP remoto (demo)'),
                                 ('000000000002', 'd-demo', ''::bytea, 'admin', 'Administración')`);
      await propio.query('DELETE FROM fhn_migraciones WHERE clave = $1', [migracion]);
      expect(await correr(['migrar'], env)).toMatchObject({ codigo: 0 });
      expect((await propio.query("SELECT solo_mcp FROM fhn_api_autenticar('000000000001')")).rows).toEqual([{ solo_mcp: true }]);
      expect((await propio.query("SELECT solo_mcp FROM fhn_api_autenticar('000000000002')")).rows).toEqual([{ solo_mcp: false }]);

      await propio.query(`INSERT INTO api_tenants (tenant, nombre) VALUES ('negocio', 'Negocio');
                          INSERT INTO api_webhooks (tenant, url, secreto, secreto_anterior, eventos)
                          VALUES ('negocio', 'https://example.invalid', 'plano:actual', 'plano:anterior', '{}');
                          DROP TRIGGER fhn_api_webhook_desactivado ON api_webhooks;
                          ALTER TABLE api_webhooks DROP COLUMN desactivado`);
      await propio.query('DELETE FROM fhn_migraciones WHERE clave = $1', [migracion]);
      expect(await correr(['migrar'], env)).toMatchObject({ codigo: 1, error: expect.stringMatching(/datos reales.*«negocio» es de producción/) });
      await expect(arrancar(env)).rejects.toThrow(/datos reales.*«negocio» es de producción/);
      expect((await propio.query(`SELECT 1 FROM pg_attribute WHERE attrelid = 'api_webhooks'::regclass
                                  AND attname = 'desactivado' AND NOT attisdropped`)).rowCount).toBe(0);
      expect((await propio.query('SELECT 1 FROM fhn_migraciones WHERE clave = $1', [migracion])).rowCount).toBe(0);
      expect((await propio.query("SELECT secreto, secreto_anterior FROM api_webhooks WHERE tenant = 'negocio'")).rows)
        .toEqual([{ secreto: 'plano:actual', secreto_anterior: 'plano:anterior' }]);
    } finally {
      await propio.end();
      await p.query(`DROP SCHEMA ${esquema} CASCADE`);
    }
  });
});
