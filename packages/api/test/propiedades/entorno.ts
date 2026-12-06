/**
 * Entorno de las propiedades de la API: tenants de prueba (modo `prueba`, CAI ficticios `DEMO00-NO-VALIDO-…`) con
 * emisor, autorizaciones de factura y notas en las cajas pedidas y llaves de caja, sobre la app en proceso.
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { DocumentoFiscal } from 'factura-hn';
import { crearApp, type ConfigApi } from '../../src/app';
import { crearTenant } from '../../src/operador';
import { cliente, cofrePrueba, crearCaja, EMISOR, FECHA_LIMITE, nombreTenant, poolPrueba, ROL, type Cliente } from '../ayuda';

export const SIN_LIMITE = { porSegundo: 1_000_000, rafaga: 1_000_000 };

/** PDF de las pruebas: determinista y con el contenido del documento, para ver de quién es cada PDF servido. */
export const pdfDePrueba = async (doc: DocumentoFiscal, o: { formato?: 'carta' | 'ticket' }) =>
  new TextEncoder().encode(`%PDF-prueba ${o.formato ?? 'carta'} ${JSON.stringify(doc)}`);

export function appPropiedades(pool: pg.Pool, config: Partial<ConfigApi> = {}) {
  return crearApp({
    pool,
    modo: 'alojado',
    rol: ROL,
    registrar: () => undefined,
    cofre: cofrePrueba,
    limiteSolicitudes: SIN_LIMITE,
    limiteTenantSolicitudes: SIN_LIMITE,
    renderPDF: pdfDePrueba,
    ...config,
  });
}

export interface TenantPrueba {
  tenant: string;
  admin: Cliente;
  llaveAdmin: string;
  /** Cliente con la llave de caja de cada punto (`'001'`, `'002'`…). */
  cajas: Record<string, Cliente>;
  llavesCaja: Record<string, string>;
}

/** CAI ficticio único por tenant, punto y tipo. */
export const caiDe = (marca: string, punto: string, tipo: string) => `DEMO00-NO-VALIDO-${marca}-${punto}0-00000000-${tipo}`;

/**
 * Tenant de prueba listo para emitir en cada punto de `cajas`: emisor, autorizaciones 01, 06 y 07 (rango 1…1 000 000)
 * y una llave de caja por punto. Con la misma `marca`, dos tenants tienen los mismos CAI.
 */
export async function tenantPrueba(app: ReturnType<typeof crearApp>, cajas: string[] = ['001'], marca = randomBytes(2).toString('hex').toUpperCase()): Promise<TenantPrueba> {
  const pool = await poolPrueba();
  const tenant = nombreTenant('props');
  const { llaveAdmin } = await crearTenant(pool, { tenant, nombre: tenant, modo: 'prueba' });
  const admin = cliente(app, llaveAdmin);
  const r = await admin('POST', '/v1/emisores', EMISOR);
  if (r.status !== 201) throw new Error(`emisor: ${r.status} ${await r.text()}`);
  const llavesCaja: Record<string, string> = {};
  const clientes: Record<string, Cliente> = {};
  for (const punto of cajas) {
    for (const tipoDocumento of ['01', '06', '07'] as const) {
      const a = await admin('POST', '/v1/autorizaciones', {
        cai: caiDe(marca, punto, tipoDocumento), tipoDocumento, establecimiento: '000', puntoEmision: punto,
        rangoInicial: 1, rangoFinal: 1_000_000, fechaLimiteEmision: FECHA_LIMITE,
      });
      if (a.status !== 201) throw new Error(`autorización: ${a.status} ${await a.text()}`);
    }
    llavesCaja[punto] = await crearCaja(admin, punto);
    clientes[punto] = cliente(app, llavesCaja[punto]!);
  }
  return { tenant, admin, llaveAdmin, cajas: clientes, llavesCaja };
}
