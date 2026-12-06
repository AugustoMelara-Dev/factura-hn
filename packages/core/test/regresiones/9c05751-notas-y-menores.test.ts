/**
 * Regresiones de 9c05751 (revisión final de la 0.3.0, núcleo):
 * - B111: un documento con notas vigentes se anulaba y el libro de ventas quedaba en negativo.
 * - B112: el tope de la nota de crédito se medía solo en el total, no por tasa (gravado e ISV).
 * - B113: la devolución total de un original en USD daba NOTA_SUPERA_ORIGINAL por redondeo.
 * - B114: anulación y nota simultáneas dejaban una nota vigente sobre un original anulado.
 * - B115: estadoAutorizacion con el último correlativo antes del rango daba restantes de más y % usado negativo.
 * - B116: crearFacturadorDemo({ caiEstricto: true }) fallaba con su propio CAI ficticio.
 * - B117: un emisor.json inválido daba un SyntaxError crudo en el emitir.mjs de `init`.
 * - B118: el HTML no explicaba «G0 = gravado 0 %».
 * - B119: `factura-hn/demo` y `factura-hn/pruebas` daban TS2307 con moduleResolution node10.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  AlmacenFiscalMemoria,
  anular,
  emitir,
  estadoAutorizacion,
  filaLibroVentas,
  registrarAutorizacion,
  renderizarHTML,
  resumenVentas,
  type DocumentoEntrada,
  type DocumentoFiscal,
} from '../../src';
import { crearFacturadorDemo } from '../../src/demo';

const SEMILLA = 905751;
const NUCLEO = join(__dirname, '..', '..');
const EMISOR = {
  rtn: '99990000000001', razonSocial: 'Comercio de Prueba', nombreComercial: 'Comercio de Prueba',
  direccionCasaMatriz: 'Dirección de prueba', direccionEstablecimiento: 'Dirección de prueba', telefono: '0000-0000',
  correo: 'ventas@ejemplo.example',
};
const CLIENTE = { nombre: 'Cliente de Prueba', rtn: '99990000000002' };
const texto = (c: number): string => `${Math.trunc(c / 100)}.${String(c % 100).padStart(2, '0')}`;
const cent = (n: number): bigint => BigInt(Math.round(n * 100));
type Linea = DocumentoEntrada['lineas'][number];
const linea = (precio: number, isv: Linea['isv'] = 'ISV15', cantidad = 1): Linea => ({ descripcion: 'Artículo', cantidad: String(cantidad), precioUnitario: texto(precio), isv });
const codigosDe = (e: unknown) => ((e as { errores?: Array<{ codigo: string }> }).errores ?? []).map((p) => p.codigo);

async function preparar() {
  const almacen = new AlmacenFiscalMemoria();
  for (const [tipo, sufijo] of [['01', '0001'], ['06', '0002'], ['07', '0003']] as const) {
    await registrarAutorizacion(almacen, {
      cai: `DEMO00-NO-VALIDO-0000-0000-${sufijo}-${tipo}`, prueba: true, tipoDocumento: tipo, establecimiento: '000',
      puntoEmision: '001', rangoInicial: 1, rangoFinal: 1000, fechaLimiteEmision: '2027-06-30',
    } as Parameters<typeof registrarAutorizacion>[1]);
  }
  return almacen;
}
const caja = (almacen: AlmacenFiscalMemoria) => ({ almacen, establecimiento: '000', puntoEmision: '001' });
const factura = (almacen: AlmacenFiscalMemoria, lineas: Linea[], extra: Partial<DocumentoEntrada> = {}) =>
  emitir({ emisor: EMISOR, cliente: CLIENTE, lineas, ...extra }, caja(almacen));
const nota = (almacen: AlmacenFiscalMemoria, original: DocumentoFiscal, lineas: Linea[], tipo: '06' | '07' = '06') =>
  emitir(
    {
      tipoDocumento: tipo, emisor: EMISOR, cliente: CLIENTE, motivo: 'Ajuste',
      referencia: { cai: original.cai, numero: original.numero, fecha: original.fechaEmision }, lineas,
    },
    caja(almacen),
  );
const intentar = <T>(p: Promise<T>) => p.then((v) => ({ v }), (e: unknown) => ({ e }));

describe('9c05751: notas vigentes, tope por tasa y menores', () => {
  it('B111: con notas vigentes el original no se anula, y el libro de ventas nunca queda en negativo', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 100, max: 1_000_000 }),
        fc.array(fc.record({ tipo: fc.constantFrom('06' as const, '07' as const), pct: fc.integer({ min: 1, max: 100 }) }), { minLength: 1, maxLength: 3 }),
        async (precio, notas) => {
          const almacen = await preparar();
          const f = await factura(almacen, [linea(precio)]);
          let vigentes = 0;
          for (const n of notas) {
            const r = await intentar(nota(almacen, f, [linea(Math.max(1, Math.floor((precio * n.pct) / 100)))], n.tipo));
            if ('v' in r) vigentes++;
          }
          const r = await intentar(anular(f.numero, { almacen, motivo: 'Error de digitación' }));
          if (vigentes > 0) expect('e' in r ? codigosDe(r.e) : ['anulado'], `${vigentes} nota(s) vigente(s)`).toContain('DOCUMENTO_CON_NOTAS');
          const docs = await almacen.transaccion((tx) => tx.documentos());
          expect(cent(resumenVentas(docs.map(filaLibroVentas)).total) >= 0n).toBe(true);
        },
      ),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B112: lo acreditado a cada tasa (gravado e ISV) nunca supera lo del original a esa tasa', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 500_000 }), // exento del original
        fc.integer({ min: 100, max: 500_000 }), // gravado al 15 % del original
        fc.array(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 1, maxLength: 3 }), // notas al 15 %
        async (exento, gravado, notas) => {
          const almacen = await preparar();
          const f = await factura(almacen, exento > 0 ? [linea(exento, 'EXENTO'), linea(gravado)] : [linea(gravado)]);
          let g15 = 0n, i15 = 0n;
          for (const p of notas) {
            const r = await intentar(nota(almacen, f, [linea(p)]));
            if ('v' in r) {
              g15 += cent(r.v.totales.importeGravado15);
              i15 += cent(r.v.totales.isv15);
            } else expect(codigosDe(r.e)).toContain('NOTA_SUPERA_ORIGINAL');
          }
          expect(g15 <= cent(f.totales.importeGravado15), `gravado 15 % acreditado ${g15} sobre ${f.totales.importeGravado15}`).toBe(true);
          expect(i15 <= cent(f.totales.isv15), `ISV 15 % acreditado ${i15} sobre ${f.totales.isv15}`).toBe(true);
        },
      ),
      { seed: SEMILLA, numRuns: 150 },
    );
  });

  it('B113: la devolución total (las mismas líneas) de un original en dólares se emite', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            cantidad: fc.integer({ min: 1, max: 20 }),
            precio: fc.integer({ min: 1, max: 10_000 }),
            isv: fc.constantFrom('ISV15' as const, 'ISV18' as const, 'EXENTO' as const),
          }),
          { minLength: 1, maxLength: 3 },
        ),
        fc.integer({ min: 10_000, max: 400_000 }), // tipo de cambio en diezmilésimas
        async (lineas, tc) => {
          const almacen = await preparar();
          const ls = lineas.map((l) => linea(l.precio, l.isv, l.cantidad));
          const f = await factura(almacen, ls, { moneda: 'USD', tipoCambio: (tc / 10_000).toFixed(4) });
          const r = await intentar(nota(almacen, f, ls));
          expect('e' in r ? codigosDe(r.e) : [], `USD ${f.totales.total} a ${f.tipoCambio}`).toEqual([]);
        },
      ),
      { seed: SEMILLA, numRuns: 200 },
    );
  });

  it('B114: anulación y nota simultáneas nunca dejan una nota vigente sobre un original anulado', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 100, max: 1_000_000 }),
        fc.constantFrom('06' as const, '07' as const),
        fc.boolean(), // cuál se lanza primero
        async (precio, tipo, anularPrimero) => {
          const almacen = await preparar();
          const f = await factura(almacen, [linea(precio)]);
          const a = () => anular(f.numero, { almacen, motivo: 'Error de digitación' });
          const n = () => nota(almacen, f, [linea(Math.max(1, Math.floor(precio / 2)))], tipo);
          const [ra, rn] = anularPrimero
            ? await Promise.allSettled([a(), n()])
            : await Promise.allSettled([n(), a()]).then(([x, y]) => [y, x] as const);
          const original = await almacen.transaccion((tx) => tx.buscarDocumento(f.numero));
          const notaVigente = rn.status === 'fulfilled' && rn.value.estado === 'EMITIDO';
          expect(original?.estado === 'ANULADO' && notaVigente, `anulación ${ra.status}, nota ${rn.status}`).toBe(false);
        },
      ),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  it('B115: con cualquier último correlativo, los restantes no superan el rango y el porcentaje usado está entre 0 y 100', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.option(fc.integer({ min: 0, max: 10_200_000 }), { nil: null }),
        (inicio, largo, ultimo) => {
          const aut = {
            cai: 'DEMO00-NO-VALIDO-0000-0000-0000-01', prueba: true, tipoDocumento: '01' as const, establecimiento: '000', puntoEmision: '001',
            rangoInicial: inicio, rangoFinal: inicio + largo, fechaLimiteEmision: '2027-06-30',
          };
          const e = estadoAutorizacion(aut as Parameters<typeof estadoAutorizacion>[0], ultimo, { hoy: '2026-11-25' });
          const dato = `rango ${inicio}–${inicio + largo}, último ${ultimo}`;
          expect(e.correlativosRestantes, dato).toBeLessThanOrEqual(largo + 1);
          expect(e.correlativosRestantes, dato).toBeGreaterThanOrEqual(0);
          expect(e.porcentajeUsado, dato).toBeGreaterThanOrEqual(0);
          expect(e.porcentajeUsado, dato).toBeLessThanOrEqual(100);
          if (ultimo !== null && ultimo < inicio) expect(e.siguienteCorrelativo, dato).toBe(inicio);
        },
      ),
      { seed: SEMILLA, numRuns: 3000 },
    );
  });

  // Ejemplo: no hay espacio de entrada que variar; la demo siempre usa el mismo CAI ficticio.
  it('B116: crearFacturadorDemo({ caiEstricto: true }) emite con su CAI ficticio', async () => {
    const demo = await crearFacturadorDemo({ caiEstricto: true });
    const doc = await demo.emitir({ lineas: [{ descripcion: 'Café', cantidad: 1, precioUnitario: '10.00' }] });
    expect(doc.modo).toBe('prueba');
  });

  it('B117: con cualquier emisor.json que no es JSON, emitir.mjs sale con 1 y un mensaje en español, sin SyntaxError', () => {
    const paquete = JSON.parse(readFileSync(join(NUCLEO, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    const cli = join(NUCLEO, paquete.bin['factura-hn']!);
    const dir = mkdtempSync(join(tmpdir(), 'fhn-reg-cli-'));
    try {
      mkdirSync(join(dir, 'node_modules'), { recursive: true });
      symlinkSync(NUCLEO, join(dir, 'node_modules', 'factura-hn'), 'junction');
      const init = spawnSync(process.execPath, [cli, 'init'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
      expect(init.status, init.stderr).toBe(0);
      const valido = readFileSync(join(dir, 'emisor.json'), 'utf8');
      // Daños típicos de una edición a mano: coma final, comilla o llave que falta, texto suelto.
      const dano = fc.oneof(
        fc.constant((s: string) => s.replace(/"\s*\n\}/, '",\n}')),
        fc.constant((s: string) => s.replace(/\}\s*$/, '')),
        fc.integer({ min: 1, max: 40 }).map((k) => (s: string) => {
          const comillas = [...s.matchAll(/"/g)].map((m) => m.index!);
          const i = comillas[k % comillas.length]!;
          return s.slice(0, i) + s.slice(i + 1);
        }),
        fc.stringMatching(/^[a-z]{1,8}$/).map((t) => (s: string) => `${t}${s}`),
      );
      fc.assert(
        fc.property(dano, (danar) => {
          const roto = danar(valido);
          let esJSON = true;
          try { JSON.parse(roto); } catch { esJSON = false; }
          fc.pre(!esJSON);
          writeFileSync(join(dir, 'emisor.json'), roto);
          const r = spawnSync(process.execPath, ['emitir.mjs'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
          expect(r.status).toBe(1);
          expect(r.stderr).toContain('emisor.json no es JSON válido');
          expect(r.stderr).not.toContain('SyntaxError');
        }),
        { seed: SEMILLA, numRuns: 12 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('B118: el HTML explica «G0 = gravado 0%» exactamente cuando hay líneas gravadas al 0 %', async () => {
    const isv = fc.constantFrom('ISV15' as const, 'ISV18' as const, 'EXENTO' as const, 'GRAVADO0' as const);
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ precio: fc.integer({ min: 1, max: 100_000 }), isv }), { minLength: 1, maxLength: 4 }), fc.boolean(), async (ls, incluye) => {
        const almacen = await preparar();
        const doc = await factura(almacen, ls.map((l) => linea(l.precio, l.isv)), { preciosIncluyenISV: incluye });
        const hayG0 = ls.some((l) => l.isv === 'GRAVADO0');
        expect(renderizarHTML(doc).includes('G0 = gravado 0%'), JSON.stringify(ls)).toBe(hayG0);
      }),
      { seed: SEMILLA, numRuns: 100 },
    );
  });

  // Ejemplo: la resolución de módulos de TypeScript no tiene un espacio de entrada que variar.
  it('B119: con moduleResolution node10, factura-hn/demo y factura-hn/pruebas resuelven a sus tipos', () => {
    const ts = createRequire(join(NUCLEO, 'package.json'))('typescript') as typeof import('typescript');
    const dir = mkdtempSync(join(tmpdir(), 'fhn-reg-node10-'));
    try {
      mkdirSync(join(dir, 'node_modules'), { recursive: true });
      symlinkSync(NUCLEO, join(dir, 'node_modules', 'factura-hn'), 'junction');
      const opciones = { moduleResolution: ts.ModuleResolutionKind.Node10, module: ts.ModuleKind.CommonJS };
      for (const sub of ['factura-hn/demo', 'factura-hn/pruebas']) {
        const r = ts.resolveModuleName(sub, join(dir, 'uso.ts'), opciones, ts.sys);
        expect(r.resolvedModule?.resolvedFileName ?? 'TS2307', sub).toMatch(/\.d\.ts$/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
