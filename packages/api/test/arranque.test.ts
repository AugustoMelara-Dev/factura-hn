/**
 * Arranque del servidor (`arrancar`): rol LOGIN propio de la API, lo que se imprime en una instalación nueva y
 * el modo por defecto. Cada prueba usa un esquema nuevo de la base de pruebas: es una instalación nueva y el
 * despachador del servidor no toca los datos de las demás pruebas.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mantenimientoApi, migrarApi, rolLoginApi, VERSION_ESQUEMA_API } from '../src/esquema';
import { comandoLlaveAdminLocal, crearLlaveOperador, crearTenant, iniciarLocal, TENANT_DEMO, TENANT_LOCAL } from '../src/operador';
import { usuarioDeUrlSiHay } from '../src/pool';
import { arrancar, lineaDeArranque } from '../src/servidor';
import { CofreSecretos, despacharWebhooks } from '../src/webhooks';
import { caiAleatorio, cerrarPool, cliente, EMISOR, FECHA_LIMITE, poolPrueba, ROL, URL_PG, venta } from './ayuda';

const esquemas: string[] = [];
const roles: string[] = [];
const pools: pg.Pool[] = [];

afterAll(async () => {
  for (const p of pools) await p.end().catch(() => undefined);
  if (!URL_PG) return;
  const p = await poolPrueba();
  for (const e of esquemas) await p.query(`DROP SCHEMA IF EXISTS ${e} CASCADE`);
  for (const r of roles) await p.query(`DROP ROLE IF EXISTS ${r}`);
  await cerrarPool();
});

const hex = () => randomBytes(4).toString('hex');

/** URL de la base de pruebas con un esquema nuevo y, si se pide, otro usuario. */
async function esquemaNuevo(dueno?: string): Promise<((usuario?: string) => string) & { esquema: string }> {
  const nombre = `prueba_arranque_${hex()}`;
  // Como el esquema public: cualquiera puede usarlo; los permisos están en cada tabla.
  await (await poolPrueba()).query(`CREATE SCHEMA ${nombre}${dueno ? ` AUTHORIZATION ${dueno}` : ''}; GRANT USAGE ON SCHEMA ${nombre} TO PUBLIC`);
  esquemas.push(nombre);
  const url = (usuario?: string) => {
    const u = new URL(URL_PG!);
    if (usuario) u.username = usuario;
    u.searchParams.set('options', `-c search_path=${nombre}`);
    return u.toString();
  };
  return Object.assign(url, { esquema: nombre });
}
const nuevoPool = (url: string) => {
  const p = new pg.Pool({ connectionString: url, max: 4 });
  pools.push(p);
  return p;
};

let salida: { log: string[]; warn: string[] };
beforeEach(() => {
  salida = { log: [], warn: [] };
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void salida.log.push(a.join(' ')));
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => void salida.warn.push(a.join(' ')));
});
afterEach(() => vi.restoreAllMocks());

const base = { PUERTO: '0', FHN_HOST: '127.0.0.1' };
const LLAVE = /fhn_(?:live|test)_[0-9a-f]{12}_[A-Za-z0-9_-]+/g;

describe('rol LOGIN de la API', () => {
  it('valida el nombre del rol LOGIN y no admite el mismo rol de la aplicación', () => {
    expect(rolLoginApi('fhn_api')).toContain('LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT');
    expect(rolLoginApi('fhn_api')).toContain('GRANT fhn_app TO fhn_api;');
    for (const malo of ['Mayusculas', 'fhn-api', 'x; DROP TABLE y', '']) expect(() => rolLoginApi(malo), malo).toThrow(/inválido/);
    expect(() => rolLoginApi('fhn_app')).toThrow(/distinto/);
  });
});

describe('línea del log al arrancar', () => {
  it('da el puerto publicado por Compose si lo recibe; dentro del contenedor sin él, no inventa una URL', () => {
    expect(lineaDeArranque({ modo: 'local', puerto: 8787, puertoPublicado: '8797', enContenedor: true })).toBe('factura-hn API (local) en http://localhost:8797 · documentación en /docs');
    const contenedor = lineaDeArranque({ modo: 'local', puerto: 8787, enContenedor: true });
    expect(contenedor).not.toContain('http://');
    expect(contenedor).toContain('FHN_PUERTO');
    expect(lineaDeArranque({ modo: 'alojado', puerto: 8790, enContenedor: false })).toBe('factura-hn API (alojado) en http://localhost:8790 · documentación en /docs');
  });
});

describe.skipIf(!URL_PG)('arranque', () => {
  it('con el puerto ocupado termina con un mensaje en español; con PUERTO=0 el log da el puerto real', async () => {
    const url = await esquemaNuevo();
    const ocupado = net.createServer();
    await new Promise<void>((r) => ocupado.listen(0, '127.0.0.1', r));
    const puerto = (ocupado.address() as net.AddressInfo).port;
    try {
      await expect(arrancar({ ...base, PUERTO: String(puerto), DATABASE_URL: url(), FHN_MODO: 'local' })).rejects.toThrow(
        `El puerto ${puerto} ya está en uso: otro proceso escucha en él. Ciérralo o elige otro con PUERTO=<número>.`,
      );
    } finally {
      ocupado.close();
    }
    const s = await arrancar({ ...base, DATABASE_URL: url(), FHN_MODO: 'local' });
    await s.cerrar();
    const linea = salida.log.find((l) => l.startsWith('factura-hn API'));
    expect(linea).toMatch(/^factura-hn API \(local\) en http:\/\/localhost:[1-9]\d* · documentación en \/docs$/);
  });

  it('con FHN_MIGRAR_URL corre como un rol LOGIN creado por la migración, sin superusuario ni BYPASSRLS, y emite de punta a punta', async () => {
    const url = await esquemaNuevo();
    const login = `fhn_api_prueba_${hex()}`;
    roles.push(login);
    const claveCifrado = randomBytes(32).toString('base64');
    const s = await arrancar({
      ...base, DATABASE_URL: url(login), FHN_MIGRAR_URL: url(), FHN_MODO: 'alojado', FHN_CLAVE_CIFRADO: claveCifrado,
    });
    expect(salida.warn.join('\n')).not.toMatch(/dueño de las tablas/);
    const dueno = nuevoPool(url());
    const runtime = nuevoPool(url(login));
    let cerrado = false;
    try {
      // Dos tenants creados por el operador (con el dueño); todo lo demás pasa por la API, como el rol LOGIN.
      const tenants = [`a-${hex()}`, `b-${hex()}`];
      const admins = [];
      for (const tenant of tenants) {
        const { llaveAdmin } = await crearTenant(dueno, { tenant, nombre: tenant });
        const admin = cliente(s.app, llaveAdmin);
        expect((await admin('POST', '/v1/emisores', EMISOR)).status).toBe(201);
        const aut = await admin('POST', '/v1/autorizaciones', {
          cai: caiAleatorio(), tipoDocumento: '01', establecimiento: '000', puntoEmision: '001', rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: FECHA_LIMITE,
        });
        expect(aut.status).toBe(201);
        expect((await admin('POST', '/v1/webhooks', { url: 'https://hooks.ejemplo.example/factura', eventos: ['documento.emitido'] })).status).toBe(201);
        admins.push(admin);
      }
      const admin = admins[0]!;
      const clave = randomUUID();
      const r = await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': clave });
      expect(r.status).toBe(201);
      const doc = (await r.json()).documento;
      const otra = await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': clave });
      expect([otra.status, otra.headers.get('idempotency-replayed')]).toEqual([201, 'true']);
      expect((await admin('GET', `/v1/documentos/${doc.numero}.pdf`)).status).toBe(200);
      expect((await admin('GET', '/v1/bitacora?origen=api')).status).toBe(200);
      expect((await admins[1]!('POST', '/v1/documentos', venta(), { 'idempotency-key': clave })).status).toBe(201);
      expect((await dueno.query('SELECT tenant, documentos FROM api_uso ORDER BY tenant')).rows.map((f) => f.documentos)).toEqual([1, 1]);
      // El despachador del servidor ya no corre: el de la prueba entrega con un receptor simulado.
      await s.cerrar();
      cerrado = true;
      await dueno.query("UPDATE api_entregas SET estado = 'PENDIENTE', intentos = 0, proximo = now()");

      // Despachador y mantenimiento, también como el rol LOGIN.
      const enviados: string[] = [];
      const n = await despacharWebhooks({
        pool: runtime, rol: ROL, cofre: new CofreSecretos(claveCifrado), permitirRedInterna: false,
        fetch: (async (u: string) => {
          enviados.push(String(u));
          return new Response(null, { status: 200 });
        }) as unknown as typeof fetch,
      });
      expect(n).toBe(2);
      expect((await dueno.query("SELECT count(*)::int AS n FROM api_entregas WHERE estado = 'ENTREGADA'")).rows[0].n).toBe(2);
      await expect(mantenimientoApi(runtime, ROL, 30)).resolves.toMatchObject({ compactadas: 0 });

      // La sesión de la API no es superusuario ni salta RLS.
      const atributos = await runtime.query('SELECT rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = current_user');
      expect(atributos.rows).toEqual([{ rolsuper: false, rolbypassrls: false, rolinherit: false }]);

      // Aunque un SQL de la sesión haga RESET ROLE, el rol LOGIN no lee ni cambia nada.
      const trasReset = async (sql: string, p: unknown[] = []) => {
        const c = await runtime.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SET LOCAL ROLE ${ROL}`);
          await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [tenants[1]]);
          await c.query('RESET ROLE');
          return await c.query(sql, p);
        } finally {
          await c.query('ROLLBACK');
          c.release();
        }
      };
      for (const [sql, p] of [
        ['SELECT * FROM api_llaves WHERE tenant = $1', [tenants[0]]],
        ['SELECT * FROM api_llaves', []],
        ['SELECT * FROM fhn_documentos', []],
        ['SELECT * FROM fhn_eventos', []],
        ['SELECT * FROM api_idempotencia', []],
        ["UPDATE fhn_documentos SET estado = 'ANULADO'", []],
        ['DELETE FROM fhn_documentos', []],
        ['DELETE FROM fhn_eventos', []],
        ['UPDATE fhn_series SET ultimo = 0', []],
        ['DELETE FROM fhn_autorizaciones', []],
      ] as [string, unknown[]][]) {
        await expect(trasReset(sql, p), sql).rejects.toThrow(/permission denied/);
      }
      await expect(trasReset('SET ROLE postgres')).rejects.toThrow(/permission denied/);
    } finally {
      if (!cerrado) await s.cerrar();
    }
  });

  it('instalación nueva en modo local: crea el tenant local sin llave, dice cómo crearla y solo imprime las llaves del demo', async () => {
    const url = await esquemaNuevo();
    const env = { ...base, DATABASE_URL: url(), FHN_MODO: 'local', FHN_DEMO: '1' };
    const s1 = await arrancar(env);
    await s1.cerrar();
    const log = salida.log.join('\n');
    expect(log).toContain(comandoLlaveAdminLocal('node packages/api/dist/cli.js'));
    expect(log).toContain('CAI FICTICIO · DOCUMENTO DE PRUEBA — SIN VALOR FISCAL');
    expect(log).toContain('node packages/api/dist/cli.js demo llave');
    // Sin FHN_MIGRAR_URL, un aviso; con FHN_MODO definido, ningún aviso de modo.
    expect(salida.warn.join('\n')).toMatch(/dueño de las tablas/);
    expect(salida.warn.join('\n')).not.toMatch(/FHN_MODO no está definida/);

    const pool = nuevoPool(url());
    const llaves = (await pool.query('SELECT tenant, prefijo FROM api_llaves ORDER BY tenant')).rows;
    expect(llaves.every((f) => f.tenant === TENANT_DEMO)).toBe(true);
    expect((await pool.query('SELECT tenant FROM api_tenants ORDER BY tenant')).rows.map((f) => f.tenant)).toEqual([TENANT_DEMO, TENANT_LOCAL]);
    // Las únicas llaves impresas son las del demo.
    const impresas = log.match(LLAVE) ?? [];
    expect(impresas).toHaveLength(2);
    expect(impresas.map((l) => l.split('_')[2]).sort()).toEqual(llaves.map((f) => f.prefijo).sort());

    // Segundo arranque: ninguna llave; sigue diciendo cómo crear la del negocio y otra llave del demo.
    salida.log.length = 0;
    await (await arrancar(env)).cerrar();
    expect(salida.log.join('\n')).not.toMatch(LLAVE);
    expect(salida.log.join('\n')).toContain(comandoLlaveAdminLocal('node packages/api/dist/cli.js'));
    expect(salida.log.join('\n')).toMatch(/demostración activa.*node packages\/api\/dist\/cli\.js demo llave/);

    // Con la llave admin creada por la consola, el aviso ya no sale. Con FHN_CONSOLA (la imagen de Docker), los
    // comandos salen como se invocan ahí.
    await crearLlaveOperador(pool, { tenant: TENANT_LOCAL, rol: 'admin', nombre: 'Administración' });
    salida.log.length = 0;
    await (await arrancar({ ...env, FHN_CONSOLA: 'docker compose exec api factura-hn-api' })).cerrar();
    expect(salida.log.join('\n')).not.toContain('llave crear local');
    expect(salida.log.join('\n')).not.toMatch(LLAVE);
    expect(salida.log.join('\n')).toContain('docker compose exec api factura-hn-api demo llave');
  });

  it('sin FHN_MODO avisa que corre en modo local y que un servicio con varios negocios usa alojado', async () => {
    const url = await esquemaNuevo();
    await (await arrancar({ ...base, DATABASE_URL: url() })).cerrar();
    const avisos = salida.warn.join('\n');
    expect(avisos).toMatch(/FHN_MODO no está definida/);
    expect(avisos).toMatch(/red interna/);
    expect(avisos).toMatch(/secretos/);
    expect(avisos).toMatch(/FHN_MODO=alojado/);
  });

  it('en modo local se niega a arrancar si la base tiene tenants de otros negocios; en alojado arranca', async () => {
    const url = await esquemaNuevo();
    const pool = nuevoPool(url());
    await migrarApi(pool, ROL);
    await crearTenant(pool, { tenant: 'otro-negocio', nombre: 'Otro negocio' });
    const error = await arrancar({ ...base, DATABASE_URL: url(), FHN_MODO: 'local' }).then(() => null, (e: Error) => e.message);
    expect(error).toMatch(/otro-negocio.*FHN_MODO=alojado/s);
    await expect(arrancar({ ...base, DATABASE_URL: url() })).rejects.toThrow(/FHN_MODO=alojado/);
    // No dejó creado el tenant local.
    expect((await pool.query("SELECT 1 FROM api_tenants WHERE tenant = 'local'")).rowCount).toBe(0);
    const s = await arrancar({ ...base, DATABASE_URL: url(), FHN_MODO: 'alojado', FHN_CLAVE_CIFRADO: randomBytes(32).toString('base64') });
    await s.cerrar();

    // El error trae el SQL para desactivar el tenant que sobra; aplicado, el modo local arranca.
    const sql = /-c "([^"]+)"/.exec(error!)![1]!;
    expect(sql).toContain("UPDATE api_tenants SET activo = false WHERE tenant = 'otro-negocio'");
    await pool.query(sql);
    await (await arrancar({ ...base, DATABASE_URL: url(), FHN_MODO: 'local' })).cerrar();
    expect((await pool.query("SELECT activo FROM api_tenants WHERE tenant = 'otro-negocio'")).rows).toEqual([{ activo: false }]);
    // Un tenant desactivado con una llave activa sigue contando.
    await crearLlaveOperador(pool, { tenant: 'otro-negocio', rol: 'admin', nombre: 'otra' });
    await expect(arrancar({ ...base, DATABASE_URL: url(), FHN_MODO: 'local' })).rejects.toThrow(/otro-negocio/);
  });

  it('en modo local sin credencial del dueño exige una base preparada y conserva el control de tenants con FORCE RLS', async () => {
    const sufijo = hex();
    const [dueno, app, login] = [`fhn_dueno_${sufijo}`, `fhn_app_${sufijo}`, `fhn_api_${sufijo}`];
    roles.push(login, app, dueno);
    const p = await poolPrueba();
    await p.query(`CREATE ROLE ${dueno} LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS`);
    const url = await esquemaNuevo(dueno);
    const administrador = nuevoPool(url(dueno));
    await migrarApi(administrador, app, { login });
    const api = nuevoPool(url(login));
    const env = { ...base, DATABASE_URL: url(login), FHN_ROL: app, FHN_MODO: 'local', FHN_MIGRAR_AL_ARRANCAR: '0' };
    await expect(arrancar(env)).rejects.toThrow(/migrar --preparar-local/);
    expect((await p.query(`SELECT tenant FROM ${url.esquema}.api_tenants`)).rows).toEqual([]);
    await iniciarLocal(administrador, { rol: app });
    await expect(arrancar({ ...env, DATABASE_URL: url(dueno) })).rejects.toThrow(/dueño de las tablas/);
    await expect(arrancar({ ...env, FHN_DEMO: '1' })).rejects.toThrow(/migrar --preparar-local/);

    await expect(api.query('SELECT * FROM api_tenants_indice')).rejects.toThrow(/permission denied/);
    await expect(api.query('SELECT * FROM api_llaves')).rejects.toThrow(/permission denied/);
    expect((await api.query('SELECT * FROM fhn_api_estado_local()')).rows).toEqual([
      { ajenos: false, local_preparado: true, local_sin_llave_admin: true, hay_demo: false },
    ]);
    await (await arrancar(env)).cerrar();
    expect(salida.log.join('\n')).toContain('llave crear local');
    expect(salida.log.join('\n')).not.toMatch(LLAVE);

    const llave = await crearLlaveOperador(administrador, { tenant: TENANT_LOCAL, rol: 'admin', nombre: 'Administración' });
    const tabla = `${url.esquema}.api_tenants`;
    await p.query(`INSERT INTO ${tabla} (tenant, nombre) VALUES ('negocio-reservado', 'Otro negocio')`);
    expect((await administrador.query("SELECT tenant FROM api_tenants_indice WHERE tenant = 'negocio-reservado'")).rowCount).toBe(1);
    // Simula la actualización desde la versión sin índice: el tenant ajeno sigue existiendo y no tiene llaves.
    await p.query(`DROP TRIGGER fhn_api_registrar_tenant ON ${tabla}; DROP TABLE ${url.esquema}.api_tenants_indice`);
    await p.query(`DELETE FROM ${url.esquema}.fhn_migraciones WHERE clave = $1`, [`api-v${VERSION_ESQUEMA_API}-${app}`]);
    await expect(arrancar(env)).rejects.toThrow(/índice de tenants/);
    await migrarApi(administrador, app, { login });
    expect((await administrador.query('SELECT tenant FROM api_tenants')).rows).toEqual([]);
    const error = await arrancar(env).then(async (s) => { await s.cerrar(); return ''; }, (e: Error) => e.message);
    expect(error).toContain('tenants de otros negocios');
    expect(error).not.toContain('negocio-reservado');

    await p.query(`UPDATE ${tabla} SET activo = false WHERE tenant = 'negocio-reservado'`);
    salida.log.length = 0;
    const s = await arrancar(env);
    try {
      expect((await cliente(s.app, llave)('GET', '/v1/sesion')).status).toBe(200);
      expect(salida.log.join('\n')).not.toContain('llave crear local');
    } finally {
      await s.cerrar();
    }
    await crearLlaveOperador(administrador, { tenant: 'negocio-reservado', rol: 'admin', nombre: 'Administración' });
    await expect(arrancar(env)).rejects.toThrow(/tenants de otros negocios/);
    expect((await p.query('SELECT relforcerowsecurity FROM pg_class WHERE oid = $1::regclass', [tabla])).rows)
      .toEqual([{ relforcerowsecurity: true }]);
  });

  it('en modo local, la llave de un tenant creado con la API en marcha recibe 403 TENANT_FUERA_DEL_MODO_LOCAL', async () => {
    const url = await esquemaNuevo();
    const pool = nuevoPool(url());
    const s = await arrancar({ ...base, DATABASE_URL: url(), FHN_MODO: 'local' });
    try {
      // Creado por fuera de la consola (que se niega en modo local), con la API ya en marcha.
      const { llaveAdmin } = await crearTenant(pool, { tenant: 'otro-negocio', nombre: 'Otro negocio' });
      const r = await cliente(s.app, llaveAdmin)('GET', '/v1/sesion');
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: { codigo: string } }).error.codigo).toBe('TENANT_FUERA_DEL_MODO_LOCAL');
      const local = await crearLlaveOperador(pool, { tenant: TENANT_LOCAL, rol: 'admin', nombre: 'Administración' });
      expect((await cliente(s.app, local)('GET', '/v1/sesion')).status).toBe(200);
    } finally {
      await s.cerrar();
    }
  });

  it('la consola no crea llaves para un tenant que no existe', async () => {
    const p = await poolPrueba();
    await expect(crearLlaveOperador(p, { tenant: `no-existe-${hex()}`, rol: 'admin', nombre: 'x' })).rejects.toThrow(/no existe: arranca la API una vez.*tenant crear/);
  });

  it('con FHN_MIGRAR_URL no arranca si DATABASE_URL usa el mismo usuario que el dueño', async () => {
    const url = await esquemaNuevo();
    expect(usuarioDeUrlSiHay(url())).toBe('postgres');
    await expect(arrancar({ ...base, DATABASE_URL: url(), FHN_MIGRAR_URL: url(), FHN_MODO: 'local' })).rejects.toThrow(/mismo usuario/);
  });

  it('con FHN_MIGRAR_URL no arranca si DATABASE_URL salta RLS', async () => {
    const url = await esquemaNuevo();
    const poderoso = `fhn_poderoso_${hex()}`;
    roles.push(poderoso);
    await (await poolPrueba()).query(`CREATE ROLE ${poderoso} LOGIN BYPASSRLS`);
    await expect(arrancar({ ...base, DATABASE_URL: url(poderoso), FHN_MIGRAR_URL: url(), FHN_MODO: 'local' })).rejects.toThrow(/BYPASSRLS.*rol LOGIN propio/s);
  });

  it('con FHN_MIGRAR_URL no arranca si DATABASE_URL puede pasar (SET ROLE) a un rol superusuario, con BYPASSRLS o pg_write_all_data', async () => {
    const url = await esquemaNuevo();
    const p = await poolPrueba();
    const conBypass = `fhn_con_bypass_${hex()}`;
    const casos: [string, string, RegExp][] = [
      [`fhn_miembro_bypass_${hex()}`, `NOINHERIT IN ROLE ${conBypass}`, /miembro de un rol con BYPASSRLS/],
      [`fhn_miembro_super_${hex()}`, 'NOINHERIT IN ROLE postgres', /miembro de un rol superusuario/],
      [`fhn_miembro_escritura_${hex()}`, 'IN ROLE pg_write_all_data', /pg_write_all_data/],
    ];
    roles.push(...casos.map((c) => c[0]), conBypass);
    await p.query(`CREATE ROLE ${conBypass} NOLOGIN BYPASSRLS`);
    for (const [login, miembro, motivo] of casos) {
      await p.query(`CREATE ROLE ${login} LOGIN ${miembro}`);
      await expect(arrancar({ ...base, DATABASE_URL: url(login), FHN_MIGRAR_URL: url(), FHN_MODO: 'local' }), login).rejects.toThrow(motivo);
    }
  });

  it('sondea y recifra ambos secretos incluso con FORCE RLS, un dueño sin BYPASSRLS y tenants sin llaves', async (ctx) => {
    const p = await poolPrueba();
    if (!(await p.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0]?.rolsuper) return ctx.skip();
    const sufijo = hex();
    const [dueno, app, login] = [`fhn_dueno_${sufijo}`, `fhn_app_${sufijo}`, `fhn_api_${sufijo}`];
    roles.push(login, app, dueno);
    await p.query(`CREATE ROLE ${dueno} LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS`);
    const url = await esquemaNuevo(dueno);
    const duenoPool = nuevoPool(url(dueno));
    await migrarApi(duenoPool, app, { login });
    const clave = randomBytes(32).toString('base64');
    const cofre = new CofreSecretos(clave);
    const yaCifrado = cofre.guardar('sin-cambiar');
    const gracia = new Date('2099-01-01T00:00:00Z');

    // Estado legado: no hay catálogo auxiliar ni app que haya creado llaves para estos dos tenants.
    const esquema = url.esquema;
    await p.query(`DROP TRIGGER fhn_api_registrar_tenant_webhook ON ${esquema}.api_webhooks`);
    await p.query(`DROP TABLE ${esquema}.api_webhooks_tenants`);
    await p.query(`DELETE FROM ${esquema}.fhn_migraciones WHERE clave = $1`, [`api-v${VERSION_ESQUEMA_API}-${app}`]);
    await p.query(`INSERT INTO ${esquema}.api_tenants (tenant, nombre) VALUES ('primero', 'Primero'), ('segundo', 'Segundo')`);
    await p.query(`INSERT INTO ${esquema}.api_webhooks (tenant, url, secreto, secreto_anterior, anterior_hasta, eventos)
                   VALUES ('primero', 'https://example.invalid', 'plano:actual', NULL, NULL, '{}'),
                          ('segundo', 'https://example.invalid', $1, 'plano:anterior', $2, '{}')`, [yaCifrado, gracia]);
    await migrarApi(duenoPool, app, { login });

    const runtime = nuevoPool(url(login));
    const consulta = 'SELECT fhn_api_hay_secretos_planos() AS hay';
    expect((await duenoPool.query('SELECT tenant FROM api_webhooks')).rows).toEqual([]);
    await expect(runtime.query('SELECT secreto_anterior FROM api_webhooks')).rejects.toThrow(/permission denied/);
    await p.query(`UPDATE ${esquema}.api_webhooks SET secreto = $1 WHERE tenant = 'primero'`, [cofre.guardar('actual')]);
    expect((await runtime.query(consulta)).rows).toEqual([{ hay: true }]);
    await p.query(`UPDATE ${esquema}.api_webhooks SET secreto = 'plano:actual' WHERE tenant = 'primero'`);
    const env = { ...base, FHN_ROL: app, FHN_MODO: 'alojado', FHN_CLAVE_CIFRADO: clave, DATABASE_URL: url(login), FHN_MIGRAR_AL_ARRANCAR: '0' };
    await expect(arrancar(env)).rejects.toThrow(/plano:/);

    await (await arrancar({ ...env, FHN_MIGRAR_URL: url(dueno) })).cerrar();
    const [primero, segundo] = (await p.query<{ secreto: string; secreto_anterior: string | null; anterior_hasta: Date | null }>(
      `SELECT secreto, secreto_anterior, anterior_hasta FROM ${esquema}.api_webhooks ORDER BY tenant`,
    )).rows;
    expect(primero!.secreto).toMatch(/^gcm:/);
    expect(cofre.leer(primero!.secreto)).toBe('actual');
    expect(segundo).toMatchObject({ secreto: yaCifrado, anterior_hasta: gracia });
    expect(segundo!.secreto_anterior).toMatch(/^gcm:/);
    expect(cofre.leer(segundo!.secreto_anterior!)).toBe('anterior');
    expect((await runtime.query(consulta)).rows).toEqual([{ hay: false }]);
    expect((await p.query('SELECT relforcerowsecurity FROM pg_class WHERE oid = $1::regclass', [`${esquema}.api_webhooks`])).rows)
      .toEqual([{ relforcerowsecurity: true }]);
  });

  it('los cupos demo cuentan altas confirmadas aunque la siguiente solicitud traiga un reloj anterior', async () => {
    const url = await esquemaNuevo();
    const p = nuevoPool(url());
    await migrarApi(p, ROL);
    const crear = async (tenant: string, creado: string, origen: string, maxPorOrigen: number, maxActivos: number) => {
      const c = await p.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE ${ROL}`);
        await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [tenant]);
        const r = await c.query<{ estado: string }>(
          `SELECT estado FROM fhn_api_crear_entorno_demo($1, 'Demo', $2::timestamptz, $2::timestamptz + interval '1 day', $3, $4, $5, 10)`,
          [tenant, creado, origen, maxPorOrigen, maxActivos],
        );
        await c.query('COMMIT');
        return r.rows[0]?.estado;
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    };
    const tarde = '2026-01-01T01:00:00Z';
    const temprano = '2026-01-01T00:00:00Z';
    expect(await crear('primero', tarde, 'a'.repeat(32), 1, 1)).toBe('ok');
    expect(await crear('por-origen', temprano, 'a'.repeat(32), 1, 10)).toBe('por_origen');
    expect(await crear('global', temprano, 'b'.repeat(32), 10, 1)).toBe('global');
  });

  it('dueño sin superusuario (Postgres administrado): migra, arranca, mantiene y devuelve el tenant de quien llama, también con error', async () => {
    const dueno = `fhn_dueno_${hex()}`;
    const app = `fhn_app_${hex()}`;
    const login = `fhn_api_${hex()}`;
    const miembroDelDueno = `fhn_api_mal_${hex()}`;
    roles.push(login, miembroDelDueno, app, dueno);
    const p = await poolPrueba();
    await p.query(`CREATE ROLE ${dueno} LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS`);
    const url = await esquemaNuevo(dueno);
    const claveCifrado = randomBytes(32).toString('base64');
    const env = { ...base, DATABASE_URL: url(login), FHN_MIGRAR_URL: url(dueno), FHN_ROL: app, FHN_MODO: 'alojado', FHN_CLAVE_CIFRADO: claveCifrado };
    await (await arrancar(env)).cerrar();
    expect((await p.query('SELECT rolsuper FROM pg_roles WHERE rolname = $1', [dueno])).rows).toEqual([{ rolsuper: false }]);

    // Un tenant que emite, con una clave vieja por compactar.
    const duenoPool = nuevoPool(url(dueno));
    const runtime = nuevoPool(url(login));
    const s2 = await arrancar(env);
    try {
      const tenant = `t-${hex()}`;
      const { llaveAdmin } = await crearTenant(duenoPool, { tenant, nombre: tenant });
      const admin = cliente(s2.app, llaveAdmin);
      expect((await admin('POST', '/v1/emisores', EMISOR)).status).toBe(201);
      expect((await admin('POST', '/v1/autorizaciones', {
        cai: caiAleatorio(), tipoDocumento: '01', establecimiento: '000', puntoEmision: '001', rangoInicial: 1, rangoFinal: 100, fechaLimiteEmision: FECHA_LIMITE,
      })).status).toBe(201);
      expect((await admin('POST', '/v1/documentos', venta(), { 'idempotency-key': 'vieja' })).status).toBe(201);
    } finally {
      await s2.cerrar();
    }
    await p.query(`UPDATE ${url.esquema}.api_idempotencia SET creada = now() - interval '40 days'`);

    const comoApp = async (fn: (c: pg.PoolClient) => Promise<void>) => {
      const c = await runtime.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE ${app}`);
        await c.query("SELECT set_config('factura_hn.tenant', 'quien-llama', true)");
        await fn(c);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    };
    const tenantActual = async (c: pg.PoolClient) => (await c.query("SELECT current_setting('factura_hn.tenant') AS t")).rows[0].t;

    // Con error a mitad del recorrido (un disparador de la prueba), el tenant de quien llama se recupera.
    await p.query(`CREATE FUNCTION ${url.esquema}.prueba_falla() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falla de prueba'; END $$`);
    await p.query(`CREATE TRIGGER prueba_falla BEFORE UPDATE ON ${url.esquema}.api_idempotencia FOR EACH ROW EXECUTE FUNCTION ${url.esquema}.prueba_falla()`);
    await comoApp(async (c) => {
      await c.query('SAVEPOINT s');
      await expect(c.query('SELECT * FROM fhn_api_mantenimiento(30)')).rejects.toThrow(/falla de prueba/);
      await c.query('ROLLBACK TO SAVEPOINT s');
      expect(await tenantActual(c)).toBe('quien-llama');
    });
    await p.query(`DROP TRIGGER prueba_falla ON ${url.esquema}.api_idempotencia`);

    // Sin error: compacta como el rol de la aplicación y también devuelve el tenant.
    await comoApp(async (c) => {
      const r = (await c.query('SELECT compactadas FROM fhn_api_mantenimiento(30)')).rows[0];
      expect(Number(r.compactadas)).toBe(1);
      expect(await tenantActual(c)).toBe('quien-llama');
    });
    await expect(mantenimientoApi(runtime, app, 30)).resolves.toMatchObject({ compactadas: 1 });
    expect((await p.query(`SELECT respuesta FROM ${url.esquema}.api_idempotencia`)).rows[0].respuesta).toEqual({ numero: '000-001-01-00000001' });

    // Un rol LOGIN miembro del dueño no se acepta como DATABASE_URL.
    await p.query(`CREATE ROLE ${miembroDelDueno} LOGIN`);
    await p.query(`GRANT ${dueno} TO ${miembroDelDueno}`);
    await expect(arrancar({ ...env, DATABASE_URL: url(miembroDelDueno) })).rejects.toThrow(/dueño de las tablas/);
  });
});
