/**
 * Un nombre de llave con una mitad suelta de un par sustituto UTF-16 (U+D800) llegaba a la bitácora (jsonb) y
 * `POST /v1/llaves` respondía 500. Ahora el esquema lo rechaza con 400, como los caracteres de control; un par
 * completo (un emoji) se sigue aceptando.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { LlaveNueva, WebhookNuevo } from '../src/esquemas';
import { cerrarPool, tenantListo, URL_PG } from './ayuda';

afterAll(cerrarPool);
const MALOS = ['Caja\ud800', '\udc00Caja', 'Ca\udbffja', 'Caja\u0000', 'Caja\u001b', '\ud800\ud800\udc00'];
const BUENOS = ['Caja 1', 'Caja 😀', '😀', 'Tab\tbien', 'Ñandú\nSegunda línea'];

describe('textos que van directo a la base', () => {
  it('el nombre de la llave rechaza mitades sueltas y caracteres de control; acepta pares completos', () => {
    for (const nombre of MALOS) expect(LlaveNueva.safeParse({ nombre, rol: 'caja' }).success, JSON.stringify(nombre)).toBe(false);
    for (const nombre of BUENOS) expect(LlaveNueva.safeParse({ nombre, rol: 'caja' }).success, JSON.stringify(nombre)).toBe(true);
  });
  it('la URL del webhook también', () => {
    expect(WebhookNuevo.safeParse({ url: 'https://ejemplo.example/\ud800', eventos: ['documento.emitido'] }).success).toBe(false);
    expect(WebhookNuevo.safeParse({ url: 'https://ejemplo.example/gancho', eventos: ['documento.emitido'] }).success).toBe(true);
  });
});

describe.skipIf(!URL_PG)('POST /v1/llaves con una mitad suelta', () => {
  it('400, no 500, y la llave no se crea', async () => {
    const { admin } = await tenantListo();
    for (const nombre of MALOS) {
      const r = await admin('POST', '/v1/llaves', { nombre, rol: 'admin' });
      expect(r.status, JSON.stringify(nombre)).toBe(400);
    }
    const ok = await admin('POST', '/v1/llaves', { nombre: 'Caja 😀', rol: 'admin' });
    expect(ok.status).toBe(201);
    const lista = (await (await admin('GET', '/v1/llaves')).json()) as { llaves: Array<{ nombre: string }> };
    expect(lista.llaves.map((l) => l.nombre).filter((n) => n.startsWith('Caja') || n.startsWith('\udc00'))).toEqual(['Caja 😀']);
  });
});
