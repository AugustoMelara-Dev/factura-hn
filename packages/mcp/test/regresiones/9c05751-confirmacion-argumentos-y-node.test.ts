/**
 * Defectos del MCP corregidos en 9c05751.
 *
 * B120: el paquete dependía del núcleo con versión exacta (`workspace:*` se publica como `0.x.y`): npm instalaba una
 * segunda copia de `factura-hn` si el proyecto ya tenía otra 0.x.
 * B127: `anular_documento` y `registrar_cai` corrían sin la confirmación del usuario.
 * B128: argumentos inválidos devolvían el texto de Zod en inglés, como error de protocolo y sin qué hacer.
 * B129: con Node anterior a 22.13, los caminos con SQLite fallaban con el mensaje de Node, sin decir qué versión
 * hace falta.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backendLocal, compilarCli, conectar, correrCli, EMISOR } from './ayuda-mcp';

const SEMILLA = 9057;

describe('MCP: confirmación, argumentos en español y versión de Node (9c05751)', () => {
  it('B120: las dependencias del monorepo en tiempo de ejecución aceptan cualquier 0.x compatible (no versión exacta)', () => {
    // Ejemplo: es el manifiesto del paquete; no hay espacio de entradas que barrer.
    const manifiesto = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };
    const internas = Object.entries(manifiesto.dependencies).filter(([, v]) => v.startsWith('workspace:'));
    expect(internas.map(([n]) => n)).toContain('factura-hn');
    for (const [nombre, version] of internas) expect([nombre, version]).toEqual([nombre, 'workspace:^']);
  });

  it('B127: sin la confirmación del usuario no se anula ni se registra un CAI', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('rechazar', 'cancelar', 'desmarcar') as fc.Arbitrary<'rechazar' | 'cancelar' | 'desmarcar'>,
        fc.stringMatching(/^[A-Za-zñÑ][A-Za-zñÑ ]{3,30}$/),
        fc.integer({ min: 1, max: 900 }),
        async (respuesta, motivo, desde) => {
          const { backend, db } = await backendLocal();
          const acepta = await conectar(backend);
          const f = await acepta.llamar('emitir_factura', { lineas: [{ descripcion: 'Artículo', cantidad: 1, precioUnitario: '10.00' }], idempotencyKey: randomUUID() });
          expect(f.error).toBe(false);
          const numero = f.datos.documento.numero as string;
          const { llamar } = await conectar(backend, { confirmacion: respuesta });
          expect((await llamar('anular_documento', { numero, motivo })).error).toBe(true);
          const c = await llamar('consultar_documento', { numero });
          expect(c.datos.documento.estado).toBe('EMITIDO');
          const reg = await llamar('registrar_cai', {
            cai: 'DEMO00-NO-VALIDO-0000-0000-0000-07', tipoDocumento: '07', establecimiento: '000', puntoEmision: '001',
            rangoInicial: desde, rangoFinal: desde + 99, fechaLimiteEmision: '2027-10-31',
          });
          expect(reg.error).toBe(true);
          const estado = await llamar('estado_cai');
          db.close();
          expect(JSON.stringify(estado.datos.autorizaciones)).not.toContain('000-001-07');
        },
      ),
      { seed: SEMILLA, numRuns: 15 },
    );
  }, 180_000);

  it('B128: argumentos inválidos dan un resultado isError en español, con SOLICITUD_INVALIDA, no el texto de Zod', async () => {
    const malos = fc.oneof(
      fc.record({ h: fc.constant('emitir_factura'), a: fc.constantFrom<Record<string, unknown>>(
        { lineas: [], idempotencyKey: 'clave-de-prueba-1' },
        { lineas: [{ descripcion: 'x', cantidad: { n: 1 }, precioUnitario: '1' }], idempotencyKey: 'clave-de-prueba-2' },
        { lineas: [{ cantidad: 1, precioUnitario: '1' }], idempotencyKey: 'clave-de-prueba-3' },
        { lineas: 'arroz', idempotencyKey: 'clave-de-prueba-4' },
        { lineas: [{ descripcion: 'x', cantidad: 1, precioUnitario: true }], idempotencyKey: 'clave-de-prueba-5' },
      ) }),
      fc.record({ h: fc.constant('consultar_documento'), a: fc.string({ maxLength: 20 }).filter((s) => !/^\d{3}-\d{3}-\d{2}-\d{8}$/.test(s)).map((numero) => ({ numero })) }),
      fc.record({ h: fc.constant('libro_ventas'), a: fc.tuple(fc.string({ maxLength: 12 }), fc.constant('2026-11-30')).filter(([d]) => !/^\d{4}-\d{2}-\d{2}$/.test(d)).map(([desde, hasta]) => ({ desde, hasta })) }),
      fc.record({ h: fc.constant('anular_documento'), a: fc.constant({ numero: '000-001-01-00000001' }) }),
    );
    const { backend, db } = await backendLocal();
    const { llamar } = await conectar(backend);
    await fc.assert(
      fc.asyncProperty(malos, async ({ h, a }) => {
        const r = await llamar(h, a);
        expect(r.protocolo).toBe(false);
        expect(r.error).toBe(true);
        expect(r.datos?.codigo).toBe('SOLICITUD_INVALIDA');
        expect(r.texto).not.toMatch(/Invalid (input|option|type)|Expected|Required|received/);
      }),
      { seed: SEMILLA, numRuns: 80 },
    );
    db.close();
  }, 120_000);

  describe('B129: versión de Node', () => {
    let compilado: { cli: string; borrar: () => void };
    beforeAll(() => {
      compilado = compilarCli();
    }, 180_000);
    afterAll(() => compilado?.borrar());

    it('B129: en Node < 22.13 los caminos con SQLite se detienen diciendo qué versión hace falta', async () => {
      // La versión se simula con un módulo que se carga antes (--import): process.versions.node es lo que lee el CLI.
      const dir = mkdtempSync(join(tmpdir(), 'fhn-reg-node-'));
      const emisor = join(dir, 'emisor.json');
      writeFileSync(emisor, JSON.stringify(EMISOR));
      const version = fc.oneof(
        fc.tuple(fc.constantFrom(18, 20, 21), fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 9 })),
        fc.tuple(fc.constant(22), fc.integer({ min: 0, max: 12 }), fc.integer({ min: 0, max: 9 })),
      ).map((v) => v.join('.'));
      const camino = fc.constantFrom<{ args: string[]; env: Record<string, string> }>(
        { args: [], env: { FHN_SQLITE: join(dir, 'f.db'), FHN_EMISOR: emisor } },
        { args: ['init', '--demo'], env: {} },
      );
      await fc.assert(
        fc.asyncProperty(version, camino, async (v, c) => {
          const preload = join(dir, `version-${v}.mjs`);
          writeFileSync(preload, `Object.defineProperty(process, 'versions', { value: { ...process.versions, node: ${JSON.stringify(v)} } });\n`);
          const cwd = mkdtempSync(join(dir, 'cwd-'));
          const r = correrCli(compilado.cli, { args: c.args, env: c.env, preload, cwd });
          expect(r.stderr).toContain('Necesitas Node 22.13');
          expect(r.stderr).toContain(`tienes ${v}`);
          expect(r.codigo).not.toBe(0);
        }),
        { seed: SEMILLA, numRuns: 8 },
      );
    }, 300_000);
  });
});
