/**
 * B50 (corregido en 3625e3d). En el modo SQLite, `emisor.json` se leía con `JSON.parse` sin validar: un archivo que
 * falta o roto daba una excepción cruda de Node, y uno incompleto arrancaba el servidor y fallaba recién en la
 * primera venta. Ahora el ejecutable se detiene al arrancar y dice, en español, qué corregir.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compilarCli, correrCli, EMISOR } from './ayuda-mcp';

const SEMILLA = 3625;
const CAMPOS = Object.keys(EMISOR) as Array<keyof typeof EMISOR>;
const MENSAJE = /No se encontró el archivo del emisor|no es un JSON válido|Datos del emisor incompletos|El archivo del emisor tiene/;

/** Un emisor.json malo: sin algunos campos, con algunos vacíos, con JSON roto o que no existe. */
const malo = fc.oneof(
  fc.subarray(CAMPOS, { minLength: 1 }).map((quitar) => ({ tipo: 'incompleto', texto: JSON.stringify(Object.fromEntries(Object.entries(EMISOR).filter(([k]) => !quitar.includes(k as never)))) })),
  fc.subarray(['rtn', 'razonSocial', 'direccionCasaMatriz'] as const, { minLength: 1 }).map((vaciar) => ({ tipo: 'vacio', texto: JSON.stringify({ ...EMISOR, ...Object.fromEntries(vaciar.map((k) => [k, ''])) }) })),
  fc.integer({ min: 1, max: 60 }).map((corte) => ({ tipo: 'roto', texto: JSON.stringify(EMISOR).slice(0, corte) })),
  fc.constant({ tipo: 'falta', texto: null as string | null }),
);

describe('MCP: emisor.json al arrancar (3625e3d)', () => {
  let compilado: { cli: string; borrar: () => void };
  beforeAll(() => {
    compilado = compilarCli();
  }, 180_000);
  afterAll(() => compilado?.borrar());

  it('B50: un emisor.json que falta, roto o incompleto detiene el arranque con un mensaje en español', async () => {
    await fc.assert(
      fc.asyncProperty(malo, async ({ texto }) => {
        const dir = mkdtempSync(join(tmpdir(), 'fhn-reg-emisor-'));
        const emisor = join(dir, 'emisor.json');
        if (texto !== null) writeFileSync(emisor, texto);
        const r = correrCli(compilado.cli, { env: { FHN_SQLITE: join(dir, 'f.db'), FHN_EMISOR: emisor }, cwd: dir });
        expect(r.stderr).toMatch(MENSAJE);
        expect(r.codigo).not.toBe(0);
      }),
      { seed: SEMILLA, numRuns: 12 },
    );
  }, 300_000);
});
