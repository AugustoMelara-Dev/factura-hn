/**
 * Regresión de f9fbe7c: los «Siguientes pasos» de `npx factura-hn demo` iban directo a `init` y `node emitir.mjs`
 * sin `npm install factura-hn`: el emitir.mjs que crea `init` importa el SDK y fallaba con ERR_MODULE_NOT_FOUND.
 *
 * Ejemplo: la salida de la demo es fija; no hay entrada que variar.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const NUCLEO = join(__dirname, '..', '..');
const paquete = JSON.parse(readFileSync(join(NUCLEO, 'package.json'), 'utf8')) as { bin: Record<string, string> };
const CLI = join(NUCLEO, paquete.bin['factura-hn']!);

describe('f9fbe7c: siguientes pasos de la demo', () => {
  it('B135: la demo indica instalar el SDK antes de init y de node emitir.mjs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fhn-reg-demo-'));
    try {
      const r = spawnSync(process.execPath, [CLI, 'demo'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
      const instalar = r.stdout.indexOf('npm install factura-hn');
      expect(instalar, 'falta «npm install factura-hn» en los siguientes pasos').toBeGreaterThanOrEqual(0);
      expect(instalar).toBeLessThan(r.stdout.indexOf('npx factura-hn init'));
      expect(instalar).toBeLessThan(r.stdout.indexOf('node emitir.mjs'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
