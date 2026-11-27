/**
 * El bin `factura-hn`, ejecutado desde `dist` como lo haría `npx factura-hn`, en un directorio temporal. Si
 * `dist` no existe o es más viejo que algún archivo de `src` (o que `package.json`), se compila antes: la prueba
 * nunca corre contra un `dist` viejo.
 */
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LEYENDA_PRUEBA } from '../src/modo';

const NUCLEO = join(__dirname, '..');
const paquete = JSON.parse(readFileSync(join(NUCLEO, 'package.json'), 'utf8')) as { version: string; bin: Record<string, string> };
const CLI = join(NUCLEO, paquete.bin['factura-hn']!);
let dir: string;

function correr(args: string[], cwd = dir) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
  return { codigo: r.status, salida: r.stdout, error: r.stderr };
}

/** Fecha de modificación más reciente de los archivos de `dir` (recursivo). */
function masReciente(dir: string): number {
  let max = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const ruta = join(dir, e.name);
    max = Math.max(max, e.isDirectory() ? masReciente(ruta) : statSync(ruta).mtimeMs);
  }
  return max;
}

/** true si falta algún archivo de `dist` que usa la prueba, o si alguno es anterior a la fuente. */
function distViejo(): boolean {
  const salidas = [CLI, join(NUCLEO, 'dist', 'demo.js'), join(NUCLEO, 'dist', 'index.js')];
  if (!salidas.every((f) => existsSync(f))) return true;
  const fuente = Math.max(masReciente(join(NUCLEO, 'src')), statSync(join(NUCLEO, 'package.json')).mtimeMs);
  return Math.min(...salidas.map((f) => statSync(f).mtimeMs)) < fuente;
}

beforeAll(() => {
  if (distViejo()) execSync('pnpm run build', { cwd: NUCLEO, stdio: 'pipe' });
  expect(distViejo()).toBe(false);
  dir = mkdtempSync(join(tmpdir(), 'fhn-cli-'));
}, 180_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('npx factura-hn', () => {
  it('el bin del paquete es dist/cli.js, con su línea #!', () => {
    expect(paquete.bin).toEqual({ 'factura-hn': './dist/cli.js' });
    expect(readFileSync(CLI, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
  });

  it('demo: emite al instante, imprime el ticket con la leyenda, escribe factura-demo.html y da los siguientes pasos', () => {
    const r = correr(['demo']);
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    expect(r.salida).toContain(LEYENDA_PRUEBA);
    expect(r.salida).toContain('N° 000-001-01-00000001');
    expect(r.salida).toContain('Siguientes pasos');
    expect(r.salida).toContain('npx factura-hn init');
    // El primer paso instala el SDK: emitir.mjs lo importa.
    expect(r.salida.indexOf('1. npm install factura-hn')).toBeGreaterThan(r.salida.indexOf('Siguientes pasos'));
    expect(r.salida.indexOf('1. npm install factura-hn')).toBeLessThan(r.salida.indexOf('npx factura-hn init'));
    const html = readFileSync(join(dir, 'factura-demo.html'), 'utf8');
    expect(html.split(`>${LEYENDA_PRUEBA}</div>`)).toHaveLength(3);
    // Otra vez: no sobrescribe, escribe factura-demo-2.html y lo dice.
    writeFileSync(join(dir, 'factura-demo.html'), 'mía');
    const otra = correr(['demo']);
    expect(otra.codigo).toBe(0);
    expect(otra.salida).toContain('factura-demo-2.html');
    expect(readFileSync(join(dir, 'factura-demo.html'), 'utf8')).toBe('mía');
    expect(readFileSync(join(dir, 'factura-demo-2.html'), 'utf8')).toContain(LEYENDA_PRUEBA);
  });

  it('init (y su alias iniciar): crea emitir.mjs y emisor.json sin sobrescribir; npm install → init → node emitir.mjs emite', () => {
    const proyecto = join(dir, 'proyecto');
    mkdirSync(join(proyecto, 'node_modules'), { recursive: true });
    // Lo que deja `npm install factura-hn`: el paquete en node_modules (aquí, un enlace al núcleo compilado).
    symlinkSync(NUCLEO, join(proyecto, 'node_modules', 'factura-hn'), 'junction');

    const r = correr(['init'], proyecto);
    expect(r.codigo).toBe(0);
    expect(r.salida).toContain('node emitir.mjs');
    const emisor = JSON.parse(readFileSync(join(proyecto, 'emisor.json'), 'utf8')) as { rtn: string; correo: string; _instrucciones: string };
    expect(emisor._instrucciones).toMatch(/FICTICIOS/);
    expect(emisor.rtn).toMatch(/^9999/);
    expect(emisor.correo).toMatch(/\.example$/);

    // No sobrescribe: ni con init ni con iniciar, salvo con --forzar.
    writeFileSync(join(proyecto, 'emisor.json'), '{"mio":true}\n');
    const otra = correr(['iniciar'], proyecto);
    expect(otra.codigo).toBe(1);
    expect(otra.error).toContain('Ya existen emitir.mjs y emisor.json');
    expect(otra.error).toContain('--forzar');
    expect(readFileSync(join(proyecto, 'emisor.json'), 'utf8')).toBe('{"mio":true}\n');
    expect(correr(['iniciar', '--forzar'], proyecto).codigo).toBe(0);
    expect(readFileSync(join(proyecto, 'emisor.json'), 'utf8')).toContain('"rtn"');

    const emitir = spawnSync(process.execPath, ['emitir.mjs'], { cwd: proyecto, encoding: 'utf8', timeout: 60_000 });
    expect(emitir.stderr).toBe('');
    expect(emitir.status).toBe(0);
    expect(emitir.stdout).toContain(LEYENDA_PRUEBA);
    expect(emitir.stdout).toMatch(/Factura 000-001-01-00000001 por L 230\.00/);
    expect(emitir.stdout).not.toContain('_instrucciones');
    expect(readFileSync(join(proyecto, 'factura.html'), 'utf8')).toContain(LEYENDA_PRUEBA);
    // Otra vez: factura.html no se sobrescribe; la nueva va a factura-2.html.
    writeFileSync(join(proyecto, 'factura.html'), 'mía');
    const segunda = spawnSync(process.execPath, ['emitir.mjs'], { cwd: proyecto, encoding: 'utf8', timeout: 60_000 });
    expect(segunda.status).toBe(0);
    expect(segunda.stdout).toContain('abre factura-2.html');
    expect(readFileSync(join(proyecto, 'factura.html'), 'utf8')).toBe('mía');
    expect(readFileSync(join(proyecto, 'factura-2.html'), 'utf8')).toContain(LEYENDA_PRUEBA);
    // El almacén es en memoria: la segunda corrida repite el número, y lo dice.
    expect(segunda.stdout).toMatch(/Factura 000-001-01-00000001 por L 230\.00/);
    expect(segunda.stdout).toContain('cada vez que corres este archivo la numeración empieza otra vez en 00000001');
    // Un emisor.json que no es JSON: mensaje en español que lo nombra y dice cómo arreglarlo, sin la pila.
    writeFileSync(join(proyecto, 'emisor.json'), '{"rtn": "99990000000001",}\n');
    const roto = spawnSync(process.execPath, ['emitir.mjs'], { cwd: proyecto, encoding: 'utf8', timeout: 60_000 });
    expect(roto.status).toBe(1);
    expect(roto.stderr).toMatch(/^emisor\.json no es JSON válido \(.+\)\. Revisa las comillas dobles, las comas/);
    expect(roto.stderr).toContain('npx factura-hn init --forzar');
    expect(roto.stderr).not.toContain('SyntaxError');
  });

  it('init dice «Ya existe» en singular con un solo archivo', () => {
    const p = join(dir, 'singular');
    mkdirSync(p);
    writeFileSync(join(p, 'emitir.mjs'), '// mío\n');
    const r = correr(['init'], p);
    expect(r.codigo).toBe(1);
    expect(r.error).toContain('Ya existe emitir.mjs en');
    expect(existsSync(join(p, 'emisor.json'))).toBe(false);
  });

  it('init --forzar conserva los archivos previos si el otro destino no es un archivo regular', () => {
    const p = join(dir, 'destino-directorio');
    mkdirSync(join(p, 'emisor.json'), { recursive: true });
    writeFileSync(join(p, 'emitir.mjs'), '// edición local\n');
    const r = correr(['init', '--forzar'], p);
    expect(r.codigo).toBe(1);
    expect(r.error).toContain('No se reemplaza emisor.json');
    expect(readFileSync(join(p, 'emitir.mjs'), 'utf8')).toBe('// edición local\n');
    expect(readdirSync(p).sort()).toEqual(['emisor.json', 'emitir.mjs'].sort());
  });

  it('dos CLI cooperantes: la segunda no inicializa hasta que la primera libera la reserva', () => {
    const p = mkdtempSync(join(dir, 'inicializaciones-'));
    const observar = join(dir, 'observar-reserva.mjs');
    writeFileSync(observar, `
      import assert from 'node:assert/strict';
      import { spawnSync } from 'node:child_process';
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { basename } from 'node:path';
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (ruta, opciones) => {
        const resultado = mkdir(ruta, opciones);
        if (basename(ruta) === '.factura-hn-init.lock') {
          const segunda = spawnSync(process.execPath, [process.argv[1], 'iniciar', '--forzar'], {
            encoding: 'utf8', timeout: 5000,
          });
          assert.equal(segunda.status, 1);
          assert.match(segunda.stderr, /otra inicialización/);
          assert.deepEqual(fs.readdirSync('.'), ['.factura-hn-init.lock']);
          console.log('Segunda CLI respetó la reserva');
        }
        return resultado;
      };
      syncBuiltinESMExports();
    `);
    const primera = spawnSync(process.execPath, ['--import', pathToFileURL(observar).href, CLI, 'init'], {
      cwd: p, encoding: 'utf8', timeout: 15_000,
    });
    expect(primera.status, primera.stderr).toBe(0);
    expect(primera.stdout).toContain('Segunda CLI respetó la reserva');
    expect(readdirSync(p).sort()).toEqual(['emisor.json', 'emitir.mjs']);
    expect(correr(['iniciar', '--forzar'], p).codigo).toBe(0);
  });

  it('init --forzar reemplaza el nombre de un archivo regular sin truncar otro enlace al mismo archivo', () => {
    const p = join(dir, 'destino-enlace-duro');
    mkdirSync(p);
    const original = join(dir, 'emisor-original.json');
    writeFileSync(original, '{"mio":true}\n');
    linkSync(original, join(p, 'emisor.json'));
    expect(correr(['init', '--forzar'], p).codigo).toBe(0);
    expect(readFileSync(join(p, 'emisor.json'), 'utf8')).toContain('"rtn"');
    expect(readFileSync(original, 'utf8')).toBe('{"mio":true}\n');
  });

  it('init --forzar restaura el primer archivo si falla la publicación del segundo', () => {
    const p = join(dir, 'fallo-al-publicar');
    mkdirSync(p);
    writeFileSync(join(p, 'emitir.mjs'), '// edición local\n');
    writeFileSync(join(p, 'emisor.json'), '{"mio":true}\n');
    const fallo = join(p, 'fallo.mjs');
    writeFileSync(fallo, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const rename = fs.renameSync;
      fs.renameSync = (origen, destino) => {
        if (destino.endsWith('emisor.json')) throw new Error('Fallo de publicación simulado');
        rename(origen, destino);
      };
      syncBuiltinESMExports();
    `);
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(fallo).href, CLI, 'init', '--forzar'], {
      cwd: p, encoding: 'utf8', timeout: 60_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Fallo de publicación simulado');
    expect(readFileSync(join(p, 'emitir.mjs'), 'utf8')).toBe('// edición local\n');
    expect(readFileSync(join(p, 'emisor.json'), 'utf8')).toBe('{"mio":true}\n');
    expect(readdirSync(p).sort()).toEqual(['emisor.json', 'emitir.mjs', 'fallo.mjs'].sort());
  });

  it('un enlace sin destino cuenta como colisión tanto al inicializar como en la demo', () => {
    const p = join(dir, 'destino-enlace-roto');
    mkdirSync(p);
    const destino = join(dir, 'sin-crear');
    // Las uniones de directorio de Windows no exigen el privilegio de crear symlinks de archivo.
    const tipo = process.platform === 'win32' ? 'junction' : 'file';
    symlinkSync(destino, join(p, 'emisor.json'), tipo);
    symlinkSync(destino, join(p, 'factura-demo.html'), tipo);

    expect(correr(['init'], p).error).toContain('Ya existe emisor.json');
    const forzado = correr(['init', '--forzar'], p);
    expect(forzado.codigo).toBe(1);
    expect(forzado.error).toContain('No se reemplaza emisor.json');
    expect(existsSync(join(p, 'emitir.mjs'))).toBe(false);

    const demo = correr(['demo'], p);
    expect(demo.codigo).toBe(0);
    expect(readFileSync(join(p, 'factura-demo-2.html'), 'utf8')).toContain(LEYENDA_PRUEBA);
    expect(lstatSync(join(p, 'factura-demo.html')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(p, 'emisor.json')).isSymbolicLink()).toBe(true);
    expect(existsSync(destino)).toBe(false);
  });

  it('una opción desconocida (o una errata) da error y código 1, sin escribir nada', () => {
    const p = join(dir, 'opciones');
    mkdirSync(p);
    const force = correr(['init', '--force'], p);
    expect(force.codigo).toBe(1);
    expect(force.error).toContain('Opción desconocida para init: «--force». ¿Quisiste decir --forzar?');
    expect(readdirSync(p)).toEqual([]);
    for (const args of [['demo', '--forzar'], ['init', '--frozar'], ['version', '-x']]) {
      const r = correr(args, p);
      expect(r.codigo, args.join(' ')).toBe(1);
      expect(r.error, args.join(' ')).toContain('Opción desconocida');
    }
    expect(readdirSync(p)).toEqual([]);
  });

  it('ayuda y versión', () => {
    for (const a of ['ayuda', '--help', '-h']) {
      const r = correr([a]);
      expect(r.codigo, a).toBe(0);
      expect(r.salida).toContain('Uso: npx factura-hn <comando>');
    }
    expect(correr([]).salida).toContain('Comandos:');
    for (const a of ['version', '--version']) expect(correr([a]).salida.trim()).toBe(paquete.version);
  });

  it('un comando desconocido da un error claro y código 1', () => {
    const r = correr(['facturar']);
    expect(r.codigo).toBe(1);
    expect(r.error).toContain('Comando desconocido: «facturar»');
    expect(r.error).toContain('demo, init (o iniciar), ayuda y version');
  });
});
