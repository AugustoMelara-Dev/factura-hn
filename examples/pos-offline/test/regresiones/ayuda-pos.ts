/**
 * Ayuda de las pruebas de regresión del POS. Los ejemplos no dependen de fast-check, así que los casos salen de un
 * generador con semilla fija (mulberry32): la misma semilla da siempre los mismos casos.
 */
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { registrarAutorizacion } from 'factura-hn';
import { crearPOS } from '../../src/pos';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba', direccionCasaMatriz: 'Dirección de prueba',
  direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000', correo: 'ventas@ejemplo.example',
};
const reloj = () => new Date('2026-11-24T15:00:00Z');

/** Números pseudoaleatorios reproducibles en [0, 1). */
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
const LETRAS = 'abcdefghijklmnopqrstuvwxyz';
export const palabra = (r: () => number) => Array.from({ length: entero(r, 3, 12) }, () => uno(r, [...LETRAS])).join('');
export const precio = (r: () => number) => (entero(r, 100, 40_000) / 100).toFixed(2);

/** POS en memoria con la autorización 01 de prueba registrada. `puerto`, si se da, va a las opciones. */
export async function posListo(puerto?: number) {
  const db = new DatabaseSync(':memory:');
  const pos = crearPOS({ db, emisor: EMISOR, establecimiento: '000', puntoEmision: '001', reloj, ...(puerto === undefined ? {} : { puerto }) } as Parameters<typeof crearPOS>[0]);
  await registrarAutorizacion(pos.almacen, {
    cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', prueba: true, tipoDocumento: '01', establecimiento: '000', puntoEmision: '001',
    rangoInicial: 1, rangoFinal: 5000, fechaLimiteEmision: '2027-10-31',
  } as Parameters<typeof registrarAutorizacion>[1], { reloj });
  return pos;
}

/** Levanta el manejador del POS en 127.0.0.1 y devuelve el puerto, cómo pedirle algo a mano y cómo cerrarlo. */
export async function servir(manejador: (req: never, res: never) => unknown) {
  const srv = createServer((req, res) => void manejador(req as never, res as never));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const puerto = (srv.address() as { port: number }).port;
  /** Solicitud con cabeceras exactas (fetch no deja cambiar Host). */
  const pedir = (ruta: string, o: { method?: string; headers?: Record<string, string>; body?: string }) =>
    new Promise<number>((resolver, rechazar) => {
      const q = request({ host: '127.0.0.1', port: puerto, path: ruta, method: o.method ?? 'POST', headers: o.headers }, (s) => {
        s.resume();
        resolver(s.statusCode ?? 0);
      });
      q.on('error', rechazar);
      q.end(o.body);
    });
  return { puerto, pedir, cerrar: () => new Promise<void>((r) => srv.close(() => r())) };
}
