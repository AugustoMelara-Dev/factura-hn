import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { crearApp, type ConfigApi } from '../src/app';
import { migrarApi } from '../src/esquema';
import { crearTenant } from '../src/operador';
import { CofreSecretos } from '../src/webhooks';

export const URL_PG = process.env.FHN_PG_URL;
export const ROL = 'fhn_app';
/** Clave de cifrado de las pruebas; nunca se usa en un despliegue real. */
export const CLAVE_CIFRADO_PRUEBA = Buffer.alloc(32, 7).toString('base64');
export const cofrePrueba = new CofreSecretos(CLAVE_CIFRADO_PRUEBA);

export const EMISOR = {
  rtn: '99990000000001',
  razonSocial: 'Ferretería Ejemplo S. de R.L.',
  nombreComercial: 'Ferretería Ejemplo',
  direccionCasaMatriz: 'Tegucigalpa, M.D.C.',
  direccionEstablecimiento: 'Tegucigalpa, M.D.C.',
  telefono: '0000-0003',
  correo: 'ventas@ejemplo.example',
};

const hex = (n: number) => randomBytes(n).toString('hex').toUpperCase();
export const caiAleatorio = () => `${hex(3)}-${hex(3)}-${hex(3)}-${hex(3)}-${hex(3)}-${hex(1)}`;
export const nombreTenant = (p = 't') => `${p}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

const DIA_MS = 86_400_000;
/** La fecha (AAAA-MM-DD, UTC) dentro de `dias` días: las pruebas no dependen del calendario. */
export const fechaEn = (dias: number): string => new Date(Date.now() + dias * DIA_MS).toISOString().slice(0, 10);
/** Fecha límite de emisión de los CAI de prueba: dentro de 300 días. */
export const FECHA_LIMITE = fechaEn(300);
/** Un instante 15 días después de `FECHA_LIMITE`, para probar autorizaciones vencidas. */
export const DESPUES_DEL_LIMITE = new Date(`${fechaEn(315)}T15:00:00Z`);

let pool: pg.Pool | null = null;
export async function poolPrueba(): Promise<pg.Pool> {
  if (!pool) {
    pool = new pg.Pool({ connectionString: URL_PG, max: 30 });
    await migrarApi(pool, ROL);
  }
  return pool;
}
export async function cerrarPool(): Promise<void> {
  await pool?.end();
  pool = null;
}

export type Cliente = (metodo: string, ruta: string, cuerpo?: unknown, cabeceras?: Record<string, string>) => Promise<Response>;

/** Cliente de prueba. Con `ip`, la solicitud llega como desde esa dirección (el socket de @hono/node-server). */
export function cliente(app: ReturnType<typeof crearApp>, llave: string | null, o: { ip?: string } = {}): Cliente {
  return async (metodo, ruta, cuerpo, cabeceras = {}) =>
    app.request(
      ruta,
      {
        method: metodo,
        headers: {
          ...(llave ? { authorization: `Bearer ${llave}` } : {}),
          ...(cuerpo !== undefined ? { 'content-type': 'application/json' } : {}),
          ...cabeceras,
        },
        body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
      },
      o.ip ? { incoming: { socket: { remoteAddress: o.ip } } } : undefined,
    );
}

/** Tenant listo para emitir: emisor y autorizaciones de factura y NC en las cajas indicadas. */
export async function tenantListo(
  config: Partial<ConfigApi> = {},
  o: { cajas?: string[]; limiteMensual?: number | null; rangoFinal?: number } = {},
) {
  const p = await poolPrueba();
  const tenant = nombreTenant();
  const { llaveAdmin } = await crearTenant(p, { tenant, nombre: tenant, limiteMensual: o.limiteMensual ?? null });
  const app = crearApp({ pool: p, modo: 'local', rol: ROL, registrar: () => undefined, cofre: cofrePrueba, ...config });
  const admin = cliente(app, llaveAdmin);
  const r = await admin('POST', '/v1/emisores', EMISOR);
  if (r.status !== 201) throw new Error(`emisor: ${r.status} ${await r.text()}`);
  const { emisor } = (await r.json()) as { emisor: { id: string } };
  for (const punto of o.cajas ?? ['001']) {
    for (const tipoDocumento of ['01', '06'] as const) {
      const a = await admin('POST', '/v1/autorizaciones', {
        cai: caiAleatorio(), tipoDocumento, establecimiento: '000', puntoEmision: punto,
        rangoInicial: 1, rangoFinal: o.rangoFinal ?? 1000, fechaLimiteEmision: FECHA_LIMITE,
      });
      if (a.status !== 201) throw new Error(`autorización: ${a.status} ${await a.text()}`);
    }
  }
  return { app, tenant, admin, llaveAdmin, emisorId: emisor.id, pool: p };
}

export const venta = (precio = '100.00', extra: Record<string, unknown> = {}) => ({
  establecimiento: '000',
  puntoEmision: '001',
  documento: { lineas: [{ descripcion: 'Martillo', cantidad: 1, precioUnitario: precio }] },
  ...extra,
});

export async function crearCaja(admin: Cliente, punto: string | null, rol: 'caja' | 'admin' = 'caja'): Promise<string> {
  const r = await admin('POST', '/v1/llaves', { nombre: `caja ${punto}`, rol, ...(punto ? { establecimiento: '000', puntoEmision: punto } : {}) });
  if (r.status !== 201) throw new Error(`llave: ${r.status} ${await r.text()}`);
  return ((await r.json()) as { secreto: string }).secreto;
}

/** Cambia el modo de un tenant como el dueño de las tablas (la API no lo permite). Solo para pruebas. */
export async function fijarModo(pool: pg.Pool, tenant: string, modo: 'prueba' | 'produccion') {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('factura_hn.tenant', $1, true)", [tenant]);
    await c.query('UPDATE api_tenants SET modo = $2 WHERE tenant = $1', [tenant, modo]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
