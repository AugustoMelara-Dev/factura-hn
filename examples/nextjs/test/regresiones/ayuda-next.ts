/**
 * Ayuda de las pruebas de regresión del ejemplo de Next.js. Los ejemplos no dependen de fast-check: los casos salen
 * de un generador con semilla fija (mulberry32). La red se reemplaza con un fetch que registra cada llamada.
 */
import { createHmac } from 'node:crypto';
import { vi } from 'vitest';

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

export const firmar = (cuerpo: string, secreto: string, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', secreto).update(`${t}.${cuerpo}`).digest('hex')}`;

/** Variables de un entorno de prueba y un fetch global que registra las llamadas (y nunca sale a la red). */
export function entornoDePrueba() {
  vi.stubEnv('FHN_API_URL', 'http://127.0.0.1:9');
  vi.stubEnv('FHN_LLAVE', 'fhn_test_regresion');
  vi.stubEnv('FHN_SECRETO_ENLACES', 'secreto-de-enlaces-de-prueba-0123456789abcdef');
  vi.stubEnv('FHN_SECRETO_WEBHOOK', 'secreto-de-webhook-de-prueba');
  const llamadas: string[] = [];
  vi.stubGlobal('fetch', async (e: RequestInfo | URL, init?: RequestInit) => {
    llamadas.push(new Request(e, init).url);
    return new Response(null, { status: 500 });
  });
  return { llamadas };
}
