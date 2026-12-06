/**
 * Regresiones de e71630a (CLI: creación coordinada de plantillas). Se corre el bin compilado (`dist/cli.js`) como
 * `npx factura-hn`, en carpetas temporales.
 *
 * Son ejemplos, no propiedades: cada defecto es un escenario del sistema de archivos (un destino que es carpeta, un
 * enlace duro o roto, otra CLI a la vez, un fallo al publicar); lo que varía es la clase de destino, no los datos.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const NUCLEO = join(__dirname, '..', '..');
const paquete = JSON.parse(readFileSync(join(NUCLEO, 'package.json'), 'utf8')) as { bin: Record<string, string> };
const CLI = join(NUCLEO, paquete.bin['factura-hn']!);
let dir: string;
const correr = (args: string[], cwd: string, previo: string[] = []) => {
  const r = spawnSync(process.execPath, [...previo, CLI, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
  return { codigo: r.status, salida: r.stdout, error: r.stderr };
};
const carpeta = (nombre: string) => {
  const p = join(dir, nombre);
  mkdirSync(p, { recursive: true });
  return p;
};
/** Módulo que se carga con `--import` antes de la CLI y reemplaza funciones de node:fs. */
const gancho = (nombre: string, codigo: string) => {
  const archivo = join(dir, nombre);
  writeFileSync(archivo, `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\n${codigo}\nsyncBuiltinESMExports();\n`);
  return ['--import', pathToFileURL(archivo).href];
};

beforeAll(() => {
  expect(existsSync(CLI), `falta ${CLI}: compila el paquete`).toBe(true);
  dir = mkdtempSync(join(tmpdir(), 'fhn-reg-cli-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('e71630a: init y demo no pisan archivos', () => {
  it('B136: init --forzar con emisor.json como carpeta no toca emitir.mjs', () => {
    const p = carpeta('destino-directorio');
    mkdirSync(join(p, 'emisor.json'));
    writeFileSync(join(p, 'emitir.mjs'), '// edición local\n');
    const r = correr(['init', '--forzar'], p);
    expect(r.codigo).toBe(1);
    expect(readFileSync(join(p, 'emitir.mjs'), 'utf8')).toBe('// edición local\n');
  });

  it('B137: una segunda CLI no inicializa mientras la primera tiene la reserva', () => {
    const p = carpeta('dos-cli');
    // Mientras la primera CLI escribe su primera plantilla, se lanza otra init --forzar en la misma carpeta.
    const previo = gancho('segunda-cli.mjs', `
      import { spawnSync } from 'node:child_process';
      let lanzada = false;
      const segunda = () => {
        if (lanzada) return;
        lanzada = true;
        const r = spawnSync(process.execPath, [process.argv[1], 'iniciar', '--forzar'], { encoding: 'utf8', timeout: 20000 });
        fs.writeFileSync(${JSON.stringify(join(dir, 'segunda.json'))}, JSON.stringify({ status: r.status, stderr: r.stderr }));
      };
      for (const f of ['writeFileSync', 'openSync']) {
        const original = fs[f];
        fs[f] = (ruta, ...resto) => {
          if (typeof ruta === 'string' && /emitir\\.mjs|emisor\\.json/.test(ruta)) segunda();
          return original(ruta, ...resto);
        };
      }`);
    const primera = correr(['init'], p, previo);
    expect(primera.codigo, primera.error).toBe(0);
    const segunda = JSON.parse(readFileSync(join(dir, 'segunda.json'), 'utf8')) as { status: number; stderr: string };
    expect(segunda.status, 'la segunda CLI debía rechazar la inicialización en curso').toBe(1);
  });

  it('B138: init --forzar reemplaza emisor.json sin truncar el archivo compartido por un enlace duro', () => {
    const p = carpeta('enlace-duro');
    const original = join(dir, 'emisor-original.json');
    writeFileSync(original, '{"mio":true}\n');
    linkSync(original, join(p, 'emisor.json'));
    expect(correr(['init', '--forzar'], p).codigo).toBe(0);
    expect(readFileSync(join(p, 'emisor.json'), 'utf8')).toContain('"rtn"');
    expect(readFileSync(original, 'utf8')).toBe('{"mio":true}\n');
  });

  it('B139: si falla la publicación del segundo archivo, el primero queda como estaba', () => {
    const p = carpeta('fallo-al-publicar');
    writeFileSync(join(p, 'emitir.mjs'), '// edición local\n');
    writeFileSync(join(p, 'emisor.json'), '{"mio":true}\n');
    // Falla cualquier escritura o renombrado hacia emisor.json (el segundo archivo de la plantilla).
    const previo = gancho('fallo.mjs', `
      for (const f of ['renameSync', 'writeFileSync']) {
        const original = fs[f];
        fs[f] = (...args) => {
          const destino = f === 'renameSync' ? args[1] : args[0];
          if (typeof destino === 'string' && destino.endsWith('emisor.json')) throw new Error('Fallo de publicación simulado');
          return original(...args);
        };
      }`);
    const r = correr(['init', '--forzar'], p, previo);
    expect(r.codigo).not.toBe(0);
    expect(r.error).toContain('Fallo de publicación simulado');
    expect(readFileSync(join(p, 'emitir.mjs'), 'utf8')).toBe('// edición local\n');
    expect(readFileSync(join(p, 'emisor.json'), 'utf8')).toBe('{"mio":true}\n');
  });

  it('B140: un enlace sin destino cuenta como archivo existente: ni init ni demo escriben a través de él', () => {
    const p = carpeta('enlace-roto');
    const destino = join(dir, 'sin-crear');
    // Las uniones de directorio de Windows no exigen el privilegio de crear symlinks de archivo.
    const tipo = process.platform === 'win32' ? 'junction' : 'file';
    symlinkSync(destino, join(p, 'emisor.json'), tipo);
    symlinkSync(destino, join(p, 'factura-demo.html'), tipo);
    correr(['init'], p);
    correr(['init', '--forzar'], p);
    correr(['demo'], p);
    expect(existsSync(destino), 'se escribió a través del enlace roto').toBe(false);
    expect(lstatSync(join(p, 'emisor.json')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(p, 'factura-demo.html')).isSymbolicLink()).toBe(true);
  });

  it('B141: la demo no sobrescribe un factura-demo.html creado entre la comprobación y la escritura', () => {
    const p = carpeta('carrera-demo');
    // Justo después de que la CLI compruebe que factura-demo.html no existe, otro proceso lo crea.
    const previo = gancho('carrera.mjs', `
      let creado = false;
      for (const f of ['existsSync', 'lstatSync', 'statSync', 'accessSync']) {
        const original = fs[f];
        fs[f] = (ruta, ...resto) => {
          let resultado, error;
          try { resultado = original(ruta, ...resto); } catch (e) { error = e; }
          if (!creado && typeof ruta === 'string' && ruta.endsWith('factura-demo.html')) {
            creado = true;
            fs.writeFileSync(ruta, 'mía');
          }
          if (error) throw error;
          return resultado;
        };
      }`);
    correr(['demo'], p, previo);
    expect(readFileSync(join(p, 'factura-demo.html'), 'utf8')).toBe('mía');
    expect(readdirSync(p)).toContain('factura-demo-2.html');
  });
});
