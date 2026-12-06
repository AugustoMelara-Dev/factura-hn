/**
 * Operaciones del operador del servidor (CLI), fuera de la API: crear tenants y su primera llave admin.
 * No hay registro público de tenants: en el modo alojado los crea quien opera el servicio.
 */
import type pg from 'pg';
import { registrarAutorizacion } from 'factura-hn';
import { autorizacionDemo, EMISOR_DEMO, LEYENDA_PRUEBA, PREFIJO_CAI_DEMO } from 'factura-hn/demo';
import { AlmacenPostgres, TABLAS_FISCALES } from '@factura-hn/postgres';
import { generarLlave, generarTokenMcp, type ModoTenant, type RolLlave } from './llaves';
import { ROL_POR_DEFECTO, TABLAS_API_FORZADAS, TABLAS_API_SIN_FORZAR } from './esquema';
import { CONSOLA_POR_DEFECTO } from './errores';
import type { CofreSecretos } from './webhooks';

export const TENANT_LOCAL = 'local';
const TENANT = /^[a-z0-9][a-z0-9_-]{0,62}$/;

async function enTenant<T>(pool: pg.Pool, tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [tenant]);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function existeTenant(pool: pg.Pool, tenant: string): Promise<boolean> {
  return (await modoDeTenant(pool, tenant)) !== null;
}

/** Modo de un tenant (`prueba` o `produccion`), o null si no existe. */
export async function modoDeTenant(pool: pg.Pool, tenant: string): Promise<ModoTenant | null> {
  return enTenant(pool, tenant, async (c) => (await c.query<{ modo: ModoTenant }>('SELECT modo FROM api_tenants WHERE tenant = $1', [tenant])).rows[0]?.modo ?? null);
}

export const MODOS_TENANT: readonly ModoTenant[] = ['prueba', 'produccion'];

/**
 * Nombres que crea el propio servidor en modo local (`local` y el demo): el operador no los usa para un negocio,
 * para que un tenant real nunca se confunda con el de demostración.
 */
export const TENANTS_RESERVADOS: readonly string[] = ['local', 'demo'];

/**
 * Crea un tenant y su primera llave admin. Devuelve la llave: se muestra una sola vez. `modo` (por defecto
 * `produccion`) no cambia después: un tenant de prueba solo registra CAI ficticios y sus llaves son `fhn_test_…`;
 * uno de producción no acepta CAI ficticios y sus llaves son `fhn_live_…`.
 */
export async function crearTenant(
  pool: pg.Pool,
  o: { tenant: string; nombre: string; limiteMensual?: number | null; modo?: ModoTenant },
): Promise<{ tenant: string; llaveAdmin: string; modo: ModoTenant }> {
  if (TENANTS_RESERVADOS.includes(o.tenant)) {
    throw new Error(`El nombre «${o.tenant}» está reservado (el servidor usa «local» y «demo» en modo local): elige otro.`);
  }
  try {
    return await crearTenantSinReserva(pool, o);
  } catch (e) {
    // 23505: el tenant ya existe (clave primaria de api_tenants).
    if ((e as { code?: string }).code === '23505' && (e as { constraint?: string }).constraint === 'api_tenants_pkey') {
      throw new Error(`El tenant «${o.tenant}» ya existe. Para otra llave: llave crear ${o.tenant} --rol admin`);
    }
    throw e;
  }
}

async function crearTenantSinReserva(
  pool: pg.Pool,
  o: { tenant: string; nombre: string; limiteMensual?: number | null; modo?: ModoTenant },
): Promise<{ tenant: string; llaveAdmin: string; modo: ModoTenant }> {
  if (!TENANT.test(o.tenant)) throw new Error('El tenant: minúsculas, dígitos, «-» o «_» (máx. 63).');
  const modo = o.modo ?? 'produccion';
  if (!MODOS_TENANT.includes(modo)) throw new Error('El modo del tenant: prueba o produccion.');
  const { llave, prefijo, hash } = generarLlave(modo);
  await enTenant(pool, o.tenant, async (c) => {
    await c.query('INSERT INTO api_tenants (tenant, nombre, limite_mensual, modo) VALUES ($1, $2, $3, $4)', [o.tenant, o.nombre, o.limiteMensual ?? null, modo]);
    await c.query("INSERT INTO api_llaves (prefijo, tenant, hash, rol, nombre) VALUES ($1, $2, $3, 'admin', 'admin inicial')", [prefijo, o.tenant, hash]);
    await c.query("INSERT INTO api_bitacora (tenant, actor, accion, detalle) VALUES ($1, 'operador', 'tenant.creado', $2)", [o.tenant, JSON.stringify({ prefijo, modo })]);
  });
  return { tenant: o.tenant, llaveAdmin: llave, modo };
}

/** Mensaje cuando se pide un token del MCP por URL que no es de una llave de caja. */
export const ERROR_TOKEN_MCP_SOLO_CAJA =
  'El token del MCP por URL solo puede ser de una llave de caja (emite, pero no anula ni administra): usa --rol caja --caja 000-001 con --mcp. Para anular o registrar CAI, usa una llave admin desde la API.';

/**
 * Llave adicional desde la consola del operador (p. ej. si se perdió la única llave admin). Lleva la marca del
 * modo de su tenant: `fhn_test_…` en uno de prueba y `fhn_live_…` en uno de producción. Con `mcp`, devuelve en su
 * lugar un token del MCP por HTTP (`fhnmcp_…`) y guarda la llave que se deriva de él, con la misma caja: revocar
 * esa llave (`DELETE /v1/llaves/{prefijo}`) apaga el token. El token va en una URL, así que solo puede ser de una
 * llave de caja: quien tenga la URL emite en esa caja, pero no anula ni administra.
 */
export async function crearLlaveOperador(
  pool: pg.Pool,
  o: { tenant: string; rol: RolLlave; nombre: string; establecimiento?: string; puntoEmision?: string; mcp?: boolean },
): Promise<string> {
  const est = o.establecimiento || null;
  const pto = o.puntoEmision || null;
  if (o.mcp && (o.rol !== 'caja' || !est || !pto)) throw new Error(ERROR_TOKEN_MCP_SOLO_CAJA);
  const tresDigitos = /^[0-9]{3}$/;
  if (Boolean(est) !== Boolean(pto) || (o.rol === 'caja' && !est) || (est && !tresDigitos.test(est)) || (pto && !tresDigitos.test(pto))) {
    throw new Error('Una llave de caja se ata a un establecimiento y punto de emisión: --caja 000-001.');
  }
  const modo = TENANT.test(o.tenant) ? await modoDeTenant(pool, o.tenant) : null;
  if (!modo) {
    throw new Error(`El tenant «${o.tenant}» no existe: arranca la API una vez (crea «${TENANT_LOCAL}») o créalo con «tenant crear».`);
  }
  const mcp = o.mcp ? generarTokenMcp(modo) : null;
  const { llave, prefijo, hash } = mcp ?? generarLlave(modo);
  await enTenant(pool, o.tenant, async (c) => {
    await c.query(
      'INSERT INTO api_llaves (prefijo, tenant, hash, rol, nombre, establecimiento, punto_emision) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [prefijo, o.tenant, hash, o.rol, o.nombre, est, pto],
    );
    await c.query("INSERT INTO api_bitacora (tenant, actor, accion, detalle) VALUES ($1, 'operador', 'llave.creada', $2)", [o.tenant, JSON.stringify({ prefijo, rol: o.rol, modo, ...(mcp ? { mcp: true } : {}) })]);
  });
  return mcp ? mcp.token : llave;
}

/**
 * Datos de DEMOSTRACIÓN, de `factura-hn/demo`: el CAI es ficticio y no sirve para facturar, y el nombre del
 * emisor lo dice. `CAI_DEMO` queda por compatibilidad: el de cada tipo termina en su código (`…-01`).
 */
export const CAI_DEMO = `${PREFIJO_CAI_DEMO}00`;
export { EMISOR_DEMO, LEYENDA_PRUEBA };

export const TENANT_DEMO = 'demo';

/**
 * Cómo invocar la consola del operador: lo que diga `FHN_CONSOLA` (la imagen de Docker la define como
 * `docker compose exec api factura-hn-api`) o, fuera de Docker, `node packages/api/dist/cli.js`.
 */
export const consolaDe = (env: NodeJS.ProcessEnv): string => env.FHN_CONSOLA?.trim() || CONSOLA_POR_DEFECTO;

/** Comando para crear la llave admin del tenant `local`. */
export const comandoLlaveAdminLocal = (consola: string): string => `${consola} llave crear local --rol admin --nombre Administración`;
/** Comando para crear otra llave de caja del demo. */
export const comandoLlaveDemo = (consola: string): string => `${consola} demo llave`;

/**
 * Bloque destacado con llaves del demo, para el log del servidor y la consola: dice que el CAI es ficticio y
 * cómo crear otra llave si se pierde.
 */
export function bloqueLlavesDemo(llaves: { caja?: string; admin?: string }, consola: string): string {
  const linea = '='.repeat(78);
  return [
    '',
    linea,
    `  DEMOSTRACIÓN · CAI FICTICIO · ${LEYENDA_PRUEBA}`,
    llaves.caja
      ? '  Tenant «demo», punto de emisión 000-001. Nada de lo que emitas aquí tiene validez fiscal.'
      : '  Tenant «demo». Nada de lo que emitas aquí tiene validez fiscal.',
    '',
    ...(llaves.caja ? [`  Llave de caja (para emitir): ${llaves.caja}`] : []),
    ...(llaves.admin ? [`  Llave admin del demo:        ${llaves.admin}`] : []),
    '',
    '  Se muestra solo esta vez. Si pierdes la llave de caja, crea otra con:',
    `    ${comandoLlaveDemo(consola)}`,
    '  Primera factura en 3 pasos: docs/api.md, «La primera factura».',
    linea,
    '',
  ].join('\n');
}

/**
 * Modo local (Art. 47): un solo negocio en su establecimiento. Crea el tenant `local` si no existe, **sin
 * llave**: la llave admin del negocio la crea el operador con la consola (`llave crear local --rol admin`), que
 * la imprime solo en su terminal y no en el log del servidor. Con `demo`, crea **además** un tenant aparte,
 * `demo`, con el emisor y un CAI ficticios y sus llaves (sin validez fiscal): el tenant `local` del negocio
 * queda limpio para su RTN y sus CAI reales.
 * Devuelve si `local` sigue sin llave admin activa, si existe el tenant `demo` y las llaves del demo creadas en
 * esta llamada.
 */
export async function iniciarLocal(
  pool: pg.Pool,
  o: { demo?: boolean; rol?: string; hoy?: Date } = {},
): Promise<{ localSinLlaveAdmin: boolean; hayDemo: boolean; demo?: { llaveAdmin: string; llaveCaja: string } }> {
  await enTenant(pool, TENANT_LOCAL, async (c) => {
    const creado = await c.query(
      "INSERT INTO api_tenants (tenant, nombre, modo) VALUES ($1, $2, 'produccion') ON CONFLICT (tenant) DO NOTHING",
      [TENANT_LOCAL, 'Instalación local'],
    );
    if (creado.rowCount) {
      await c.query("INSERT INTO api_bitacora (tenant, actor, accion, detalle) VALUES ($1, 'operador', 'tenant.creado', '{}')", [TENANT_LOCAL]);
    }
  });
  const localSinLlaveAdmin = await enTenant(pool, TENANT_LOCAL, async (c) =>
    !(await c.query("SELECT 1 FROM api_llaves WHERE tenant = $1 AND rol = 'admin' AND revocada IS NULL", [TENANT_LOCAL])).rowCount,
  );
  const hayDemo = await existeTenant(pool, TENANT_DEMO);
  const r: { localSinLlaveAdmin: boolean; hayDemo: boolean; demo?: { llaveAdmin: string; llaveCaja: string } } = { localSinLlaveAdmin, hayDemo };
  if (o.demo && !hayDemo) {
    r.demo = await crearDemo(pool, o);
    r.hayDemo = true;
  }
  return r;
}

interface EstadoLocal {
  ajenos: boolean;
  local_preparado: boolean;
  local_sin_llave_admin: boolean;
  hay_demo: boolean;
}

/** Comprueba una instalación ya preparada desde el LOGIN de la API, con una sola instantánea de lectura. */
export async function exigirLocalPreparado(
  pool: pg.Pool,
  o: { rol: string; consola: string; demo: boolean },
): Promise<{ localSinLlaveAdmin: boolean; hayDemo: boolean }> {
  const preparar = `Ejecuta «${o.consola} migrar --preparar-local» con la conexión del dueño.`;
  const c = await pool.connect();
  let estado: EstadoLocal | undefined;
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const r = await c.query<EstadoLocal>('SELECT * FROM fhn_api_estado_local()');
    // Además del permiso de sondeo, el LOGIN debe poder adoptar el rol de la aplicación al atender.
    await c.query("SELECT set_config('role', $1, true)", [o.rol]);
    await c.query('COMMIT');
    estado = r.rows[0];
  } catch {
    await c.query('ROLLBACK').catch(() => undefined);
    throw new Error(`No se pudo comprobar la instalación local con el rol de la API. ${preparar}`);
  } finally {
    c.release();
  }
  if (estado?.ajenos === true) {
    throw new Error(
      'La base tiene tenants de otros negocios y el modo local es para un solo negocio. ' +
        'Revísala con el dueño de las tablas o usa FHN_MODO=alojado si la base sirve a varios negocios.',
    );
  }
  if (estado?.ajenos !== false || estado.local_preparado !== true || (o.demo && estado.hay_demo !== true)) {
    throw new Error(`La base no está preparada para el modo local. ${preparar}`);
  }
  return { localSinLlaveAdmin: estado.local_sin_llave_admin, hayDemo: estado.hay_demo };
}

/**
 * Otra llave del tenant `demo` (por defecto de caja, en 000-001), para quien perdió la del log. Falla si el demo
 * no existe: se crea al arrancar en modo local con `FHN_DEMO=1`.
 */
export async function crearLlaveDemo(pool: pg.Pool, o: { rol?: RolLlave } = {}): Promise<string> {
  if (!(await existeTenant(pool, TENANT_DEMO))) {
    throw new Error('El tenant «demo» no existe: arranca la API una vez en modo local con FHN_DEMO=1 (el docker-compose.yml lo trae).');
  }
  if (!(await esDemoFicticio(pool))) {
    throw new Error('El tenant «demo» de esta base no es el de demostración (no tiene el emisor ni el CAI ficticios): «demo llave» no le crea llaves. Usa «llave crear».');
  }
  if ((await modoDeTenant(pool, TENANT_DEMO)) !== 'prueba') {
    throw new Error('El tenant «demo» de esta base es de producción (tiene autorizaciones o documentos con un CAI real): «demo llave» no le crea llaves. Usa «llave crear».');
  }
  const rol = o.rol ?? 'caja';
  return crearLlaveOperador(pool, rol === 'caja'
    ? { tenant: TENANT_DEMO, rol, nombre: 'Caja demo (consola)', establecimiento: '000', puntoEmision: '001' }
    : { tenant: TENANT_DEMO, rol, nombre: 'Admin demo (consola)' });
}

/** Si el tenant `demo` es el de demostración: tiene el emisor ficticio o algún CAI ficticio (`DEMO00-NO-VALIDO-…`). */
export async function esDemoFicticio(pool: pg.Pool): Promise<boolean> {
  const prefijoCai = CAI_DEMO.slice(0, CAI_DEMO.indexOf('NO-VALIDO-') + 'NO-VALIDO-'.length);
  return enTenant(pool, TENANT_DEMO, async (c) => {
    const r = await c.query<{ demo: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM api_emisores WHERE tenant = $1 AND datos->>'rtn' = $2)
           OR EXISTS (SELECT 1 FROM fhn_autorizaciones WHERE tenant = $1 AND starts_with(cai, $3)) AS demo`,
      [TENANT_DEMO, EMISOR_DEMO.rtn, prefijoCai],
    );
    return r.rows[0]?.demo === true;
  });
}

/**
 * Tenants distintos de `local` y `demo` que siguen en uso, para negarse a arrancar en modo local con datos de
 * varios negocios. Se ignoran los desactivados (`activo = false`) sin llaves activas. Corre con el dueño de las
 * tablas. `api_tenants` fuerza RLS también al dueño, así que cada tenant se revisa con su tenant fijado.
 * El índice privado permite encontrar candidatos incluso si no tienen llaves.
 */
export async function tenantsAjenosAlModoLocal(pool: pg.Pool, maximo = 5): Promise<string[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const candidatos = (await c.query<{ tenant: string }>(
      `SELECT tenant FROM (SELECT tenant FROM api_llaves UNION SELECT tenant FROM api_tenants_indice) t
        WHERE tenant NOT IN ($1, $2) ORDER BY tenant`,
      [TENANT_LOCAL, TENANT_DEMO],
    )).rows.map((f) => f.tenant);
    const ajenos: string[] = [];
    for (const tenant of candidatos) {
      await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [tenant]);
      const f = (await c.query<{ activo: boolean | null; llaves: boolean }>(
        `SELECT (SELECT activo FROM api_tenants WHERE tenant = $1) AS activo,
                EXISTS (SELECT 1 FROM api_llaves WHERE tenant = $1 AND revocada IS NULL) AS llaves`,
        [tenant],
      )).rows[0]!;
      if (f.activo === false && !f.llaves) continue;
      ajenos.push(tenant);
      if (ajenos.length >= maximo) break;
    }
    await c.query('COMMIT');
    return ajenos;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Mensaje de `tenant crear` en modo local (o sin FHN_MODO): el modo local es de un solo negocio. Si se creara el
 * tenant, tendría webhooks del modo local (sin el filtro de la red interna) hasta el próximo arranque, que se negaría
 * a seguir (ver `errorTenantsAjenos`).
 */
export function errorTenantEnModoLocal(tenant: string): string {
  return [
    `No se crea «${tenant}»: el modo local es para un solo negocio (el tenant «${TENANT_LOCAL}»; «${TENANT_DEMO}» es el de demostración).`,
    'Si la base sirve a varios negocios, arranca con FHN_MODO=alojado (y FHN_CLAVE_CIFRADO), y corre esta consola también con FHN_MODO=alojado.',
    `Para tu propio negocio no hace falta otro tenant: crea su llave con «llave crear ${TENANT_LOCAL} --rol admin».`,
  ].join('\n');
}

/** Mensaje de error del modo local con tenants ajenos: cómo arreglarlo, con el SQL para desactivarlos. */
export function errorTenantsAjenos(ajenos: string[]): string {
  const sql = ajenos
    .map((t) => `SELECT set_config('factura_hn.tenant', '${t}', true); UPDATE api_tenants SET activo = false WHERE tenant = '${t}'; ` +
      `UPDATE api_llaves SET revocada = now() WHERE tenant = '${t}' AND revocada IS NULL;`)
    .join(' ');
  return [
    `La base tiene tenants de otros negocios (${ajenos.join(', ')}) y el modo local es para un solo negocio.`,
    'Si la base sirve a varios negocios, arranca con FHN_MODO=alojado (y FHN_CLAVE_CIFRADO).',
    'Si esos tenants sobran, desactívalos y revoca sus llaves con el dueño de las tablas (no se borra nada), por ejemplo:',
    `  docker compose exec db psql -U postgres -d factura_hn -c "${sql}"`,
  ].join('\n');
}

/**
 * Recifra ambos secretos en una sola transacción del dueño. Se conservan los plazos de gracia y los secretos
 * ya cifrados. Devuelve el número de webhooks modificados (un webhook con dos secretos cuenta una vez).
 */
export async function recifrarSecretosWebhook(pool: pg.Pool, cofre: CofreSecretos): Promise<number> {
  if (!cofre.cifra) return 0;
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const tenants = await c.query<{ tenant: string }>('SELECT tenant FROM api_webhooks_tenants ORDER BY tenant');
    let total = 0;
    for (const { tenant } of tenants.rows) {
      await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [tenant]);
      const filas = await c.query<{ id: string; secreto: string; secreto_anterior: string | null }>(
        `SELECT id, secreto, secreto_anterior FROM api_webhooks WHERE tenant = $1
          AND (secreto LIKE 'plano:%' OR secreto_anterior LIKE 'plano:%') ORDER BY id FOR UPDATE`,
        [tenant],
      );
      const cifrar = (s: string | null) => s?.startsWith('plano:') ? cofre.guardar(cofre.leer(s)) : s;
      for (const f of filas.rows) {
        await c.query('UPDATE api_webhooks SET secreto = $3, secreto_anterior = $4 WHERE tenant = $1 AND id = $2',
          [tenant, f.id, cifrar(f.secreto), cifrar(f.secreto_anterior)]);
      }
      total += filas.rows.length;
    }
    await c.query('COMMIT');
    return total;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

async function crearDemo(pool: pg.Pool, o: { rol?: string; hoy?: Date }): Promise<{ llaveAdmin: string; llaveCaja: string }> {
  const { llaveAdmin } = await crearTenantSinReserva(pool, { tenant: TENANT_DEMO, nombre: 'Demostración (CAI ficticio)', modo: 'prueba' });
  await enTenant(pool, TENANT_DEMO, (c) => c.query('INSERT INTO api_emisores (tenant, datos) VALUES ($1, $2)', [TENANT_DEMO, JSON.stringify(EMISOR_DEMO)]));
  const hoy = o.hoy ?? new Date();
  const almacen = new AlmacenPostgres(pool, { tenant: TENANT_DEMO, rol: o.rol ?? ROL_POR_DEFECTO });
  // Rango 1–5000, como los demos creados antes de factura-hn/demo; `prueba: true` lo marca de prueba.
  for (const tipoDocumento of ['01', '06', '07'] as const) {
    await registrarAutorizacion(almacen, autorizacionDemo({ hoy, tipoDocumento, rangoFinal: 5000 }), { actor: 'operador:demo' });
  }
  const llaveCaja = await crearLlaveOperador(pool, { tenant: TENANT_DEMO, rol: 'caja', nombre: 'Caja 1 (demo)', establecimiento: '000', puntoEmision: '001' });
  return { llaveAdmin, llaveCaja };
}

// --- Modo demo (FHN_MODO=demo) -----------------------------------------------------------------------------------

/** Tablas con columna `tenant`: la revisión del modo demo las mira todas. */
const TABLAS_CON_TENANT = [...TABLAS_API_FORZADAS, ...TABLAS_API_SIN_FORZAR, ...TABLAS_FISCALES];

/**
 * Por qué una base no sirve para el modo demo, o `[]`. El modo demo no debe compartir base con datos
 * reales, y la revisión falla cerrada: cualquier tenant con filas en cualquier tabla (aunque no tenga llaves) que no
 * sea un entorno de la demostración, cualquier tenant de producción y cualquier CAI real (en autorizaciones o en
 * documentos) la descartan. Se ejecuta antes de migrar: una base vacía no tiene tablas y una versión anterior
 * puede no tener aún `modo` o `api_demo_entornos` (en ese caso ninguna fila se considera parte de la demo).
 * Un dueño sin BYPASSRLS quita FORCE solo sobre las tablas forzadas y solo dentro de la transacción que se revierte.
 */
export async function datosRealesEnBase(pool: pg.Pool): Promise<string[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // Solo el esquema que recibirá la migración; una tabla homónima en el resto del search_path no cuenta.
    await c.query("SELECT set_config('search_path', format('%I, pg_temp', current_schema()), true)");
    const tablas = new Map((await c.query<{ relname: string; relkind: string; relforcerowsecurity: boolean; tiene_modo: boolean }>(
      `SELECT relname, relkind, relforcerowsecurity,
              EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = c.oid AND attname = 'modo' AND NOT attisdropped) AS tiene_modo
         FROM pg_class c WHERE relnamespace = current_schema()::regnamespace AND relname = ANY($1)`,
      [TABLAS_CON_TENANT],
    )).rows.map((f) => [f.relname, f]));
    if (!tablas.size) return [];
    // Si la conexión no puede ver todas las filas, la consulta debe fallar en vez de dar un falso «vacío».
    await c.query('SET LOCAL row_security = off');
    const yo = (await c.query<{ salta: boolean }>('SELECT rolsuper OR rolbypassrls AS salta FROM pg_roles WHERE rolname = current_user')).rows[0];
    const presentes = TABLAS_CON_TENANT.filter((t) => tablas.has(t));
    for (const t of presentes) {
      const tabla = tablas.get(t)!;
      if (tabla.relkind !== 'r' && tabla.relkind !== 'p') throw new Error(`FHN_MODO=demo: el esquema de la base no es compatible (${t} no es una tabla).`);
      if (!yo?.salta && tabla.relforcerowsecurity) await c.query(`ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY`);
    }
    const vacio = 'SELECT NULL::text AS tenant WHERE false';
    const todos = presentes.map((t) => `SELECT tenant FROM ${t}`).join(' UNION ');
    const reales = [
      tablas.has('fhn_autorizaciones') && "SELECT tenant FROM fhn_autorizaciones WHERE NOT starts_with(upper(btrim(cai)), 'DEMO00-NO-VALIDO-')",
      tablas.has('fhn_documentos') && "SELECT tenant FROM fhn_documentos WHERE NOT starts_with(upper(btrim(coalesce(datos->>'cai', ''))), 'DEMO00-NO-VALIDO-')",
    ].filter(Boolean).join(' UNION ') || vacio;
    const modos = tablas.get('api_tenants')?.tiene_modo ? 'SELECT tenant, modo FROM api_tenants' : 'SELECT NULL::text AS tenant, NULL::text AS modo WHERE false';
    const entornos = tablas.has('api_demo_entornos') ? 'SELECT tenant FROM api_demo_entornos' : vacio;
    const f = (await c.query<{ tenant: string; motivo: string }>(
      `WITH todos AS (${todos}), reales AS (${reales}), modos AS (${modos}), entornos AS (${entornos})
       SELECT t.tenant,
              CASE WHEN m.modo = 'produccion' THEN 'produccion'
                   WHEN r.tenant IS NOT NULL THEN 'cai_real'
                   ELSE 'ajeno' END AS motivo
         FROM todos t
         LEFT JOIN modos m USING (tenant)
         LEFT JOIN reales r USING (tenant)
         LEFT JOIN entornos e USING (tenant)
        WHERE r.tenant IS NOT NULL OR e.tenant IS NULL OR m.modo IS DISTINCT FROM 'prueba'
        ORDER BY t.tenant LIMIT 5`,
    )).rows;
    return f.map(({ tenant, motivo }) =>
      motivo === 'produccion' ? `el tenant «${tenant}» es de producción`
        : motivo === 'cai_real' ? `el tenant «${tenant}» tiene un CAI real`
          : `el tenant «${tenant}» no es un entorno de la demostración`);
  } finally {
    const error = await c.query('ROLLBACK').then(() => undefined, () => true);
    c.release(error);
  }
}

/** Mensaje de error del modo demo sobre una base con datos reales. */
export function errorDatosRealesEnDemo(motivos: string[]): string {
  return [
    `FHN_MODO=demo necesita una base solo para la demostración, y esta tiene datos reales: ${motivos.join('; ')}.`,
    'El modo demo lo usa cualquiera: crea una base aparte para ella (p. ej. factura_hn_demo) y no la compartas',
    'con la de ningún negocio.',
  ].join('\n');
}

/**
 * Borra los entornos de demostración vencidos a la hora `ahora`, de a `porTransaccion` (50) por transacción, hasta que no quede
 * ninguno. `fhn_api_purgar_demo` corre como el dueño de las tablas (SECURITY DEFINER): sirve desde la API (con el rol
 * de la aplicación) y desde la consola del operador. Devuelve cuántos borró.
 */
export async function purgarEntornosDemo(pool: pg.Pool, o: { rol?: string; ahora?: Date; porTransaccion?: number } = {}): Promise<number> {
  const almacen = new AlmacenPostgres(pool, o.rol ? { rol: o.rol } : {});
  const porTransaccion = o.porTransaccion ?? 50;
  let total = 0;
  for (;;) {
    const n = await almacen.transaccion(async (t) => {
      const tx = t as unknown as { consulta: <F>(sql: string, p?: unknown[]) => Promise<{ rows: F[] }> };
      return (await tx.consulta<{ n: number }>('SELECT fhn_api_purgar_demo($1, $2) AS n', [o.ahora ?? new Date(), porTransaccion])).rows[0]!.n;
    });
    total += n;
    if (n < porTransaccion) return total;
  }
}

/** Cifras de la demostración: entornos vigentes, vencidos por borrar y si está en pausa. */
export async function resumenDemo(pool: pg.Pool, o: { rol?: string; ahora?: Date } = {}): Promise<{ activos: number; vencidos: number; pausado: boolean }> {
  const almacen = new AlmacenPostgres(pool, o.rol ? { rol: o.rol } : {});
  return almacen.transaccion(async (t) => {
    const tx = t as unknown as { consulta: <F>(sql: string, p?: unknown[]) => Promise<{ rows: F[] }> };
    const f = (await tx.consulta<{ activos: string; vencidos: string; pausado: boolean }>('SELECT * FROM fhn_api_demo_resumen($1)', [o.ahora ?? new Date()])).rows[0]!;
    return { activos: Number(f.activos), vencidos: Number(f.vencidos), pausado: f.pausado };
  });
}

/** Interruptor global de la demostración (con el dueño de las tablas). La API lo nota en a lo sumo 5 segundos. */
export async function pausarDemo(pool: pg.Pool, pausado: boolean, motivo?: string): Promise<void> {
  await pool.query('UPDATE api_demo_control SET pausado = $1, motivo = $2, cambiado = now() WHERE id', [pausado, motivo?.slice(0, 200) ?? null]);
}
