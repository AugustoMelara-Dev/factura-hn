/**
 * Ayuda de las pruebas de regresión de la tienda Express. La API se reemplaza por un objeto que registra cada
 * llamada. Los ejemplos no dependen de fast-check: los casos salen de un generador con semilla fija (mulberry32).
 */
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { crearTienda } from '../../src/app';

export function azar(semilla: number): () => number {
  let a = semilla >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const entero = (r: () => number, min: number, max: number) => min + Math.floor(r() * (max - min + 1));
export const uno = <T>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
export const palabra = (r: () => number) => Array.from({ length: entero(r, 3, 12) }, () => uno(r, [...'abcdefghijklmnopqrstuvwxyz'])).join('');
export const numeroFactura = (r: () => number) => `000-001-01-${String(entero(r, 1, 99_999_999)).padStart(8, '0')}`;

export const SECRETO = 'secreto-de-prueba-webhook';
/** Cabecera de firma como la de la API: `t=<segundos>,v1=<HMAC-SHA256 de "t.cuerpo">`. */
export const firmar = (cuerpo: string, secreto = SECRETO, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', secreto).update(`${t}.${cuerpo}`).digest('hex')}`;

/** Cliente de la API simulado: registra cada llamada. `falla` hace que emitir lance ese error. */
export function fhnFalso(o: { falla?: () => unknown; tenantDePrueba?: boolean } = {}) {
  const llamadas: string[] = [];
  const fhn = {
    async emitir(_cuerpo: unknown, opciones: { idempotencyKey: string }) {
      llamadas.push(`emitir ${opciones.idempotencyKey}`);
      if (o.falla) throw o.falla();
      return { documento: { numero: '000-001-01-00000001', totales: { total: 245 } }, repetida: false };
    },
    async descargar(numero: string) {
      llamadas.push(`descargar ${numero}`);
      return new Uint8Array([37, 80, 68, 70]);
    },
    async exigirTenantDePrueba() {
      llamadas.push('preflight');
      if (o.tenantDePrueba === false) throw new Error('Este ejemplo requiere una llave fhn_test_ de un tenant de prueba.');
    },
  };
  return { fhn: fhn as never, llamadas };
}

type Opciones = Parameters<typeof crearTienda>[0];
/** Tienda escuchando en 127.0.0.1 con las opciones dadas (las que no conoce una versión se ignoran). */
export async function tienda(o: Record<string, unknown>) {
  const app = crearTienda({ secretoWebhook: SECRETO, guardarFactura: async () => undefined, ...o } as unknown as Opciones);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { base, cerrar: () => new Promise<void>((r) => srv.close(() => r())) };
}
