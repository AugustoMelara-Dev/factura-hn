/**
 * B95 (corregido en cc2bbd0). `verificarFirmaWebhook` armaba un Map con las partes de la cabecera: con dos `v1`
 * (la API firma con el secreto anterior y el nuevo durante la rotación) se quedaba con la última, y un aviso
 * legítimo cuya firma válida no iba al final se rechazaba.
 */
import { createHmac } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { verificarFirmaWebhook } from '../../src';

const SEMILLA = 22_95;
const firma = (secreto: string, cuerpo: string, t: number) => `v1=${createHmac('sha256', secreto).update(`${t}.${cuerpo}`).digest('hex')}`;

describe('verificación de webhooks con varias firmas v1 (cc2bbd0)', () => {
  it('B95: con hasta 8 firmas v1, basta una válida en cualquier posición', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 200 }),
        fc.stringMatching(/^[A-Za-z0-9_-]{8,40}$/),
        fc.uniqueArray(fc.stringMatching(/^[A-Za-z0-9_-]{8,40}$/), { minLength: 1, maxLength: 7 }),
        fc.nat(),
        fc.integer({ min: 1_700_000_000, max: 1_900_000_000 }),
        async (cuerpo, secreto, otros, posicion, t) => {
          fc.pre(!otros.includes(secreto));
          const ajenas = otros.map((s) => firma(s, cuerpo, t));
          const i = posicion % (ajenas.length + 1);
          const v1 = [...ajenas.slice(0, i), firma(secreto, cuerpo, t), ...ajenas.slice(i)];
          const cabecera = [`t=${t}`, ...v1].join(',');
          const ahora = () => t * 1000;
          expect(await verificarFirmaWebhook(cuerpo, cabecera, secreto, { ahora })).toBe(true);
          // Sin la válida, ninguna de las ajenas verifica.
          expect(await verificarFirmaWebhook(cuerpo, [`t=${t}`, ...ajenas].join(','), secreto, { ahora })).toBe(false);
        },
      ),
      { seed: SEMILLA, numRuns: 300 },
    );
  });
});
