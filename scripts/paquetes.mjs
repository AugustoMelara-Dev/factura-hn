// Paquetes que se publican en npm, compartido por la verificación, el humo y la publicación.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Carpetas en packages/, en orden de dependencias: cada paquete va después de los que usa. */
export const PUBLICABLES = ['core', 'pdf', 'postgres', 'sqlite', 'cliente', 'mcp'];

/**
 * La publicación de confianza (OIDC) de npm exige que repository.url coincida exactamente con el repositorio de
 * GitHub que publica. Si el repositorio cambia, esta línea cambia con él.
 */
export const REPOSITORIO = 'git+https://github.com/AugustoMelara-Dev/factura-hn.git';

const commit = (raiz) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: raiz, encoding: 'utf8' }).trim();
const sha256 = (archivo) => createHash('sha256').update(readFileSync(archivo)).digest('hex');

export function guardarTarballs(raiz, destino, comprobados) {
  mkdirSync(destino);
  const paquetes = {};
  for (const carpeta of PUBLICABLES) {
    const { archivo, nombre, version } = comprobados[carpeta];
    const copia = join(destino, `${carpeta}.tgz`);
    copyFileSync(archivo, copia);
    paquetes[carpeta] = { nombre, version, sha256: sha256(copia) };
  }
  writeFileSync(join(destino, 'manifest.json'), `${JSON.stringify({ commit: commit(raiz), paquetes }, null, 2)}\n`);
}

export function leerTarballs(raiz, destino) {
  const indice = JSON.parse(readFileSync(join(destino, 'manifest.json'), 'utf8'));
  if (indice.commit !== commit(raiz)) throw new Error('el artefacto de paquetes no corresponde a este commit');
  const tarballs = {};
  for (const carpeta of PUBLICABLES) {
    const esperado = JSON.parse(readFileSync(join(raiz, 'packages', carpeta, 'package.json'), 'utf8'));
    const p = indice.paquetes?.[carpeta];
    const archivo = resolve(destino, `${carpeta}.tgz`);
    if (p?.nombre !== esperado.name || p?.version !== esperado.version || p.sha256 !== sha256(archivo)) {
      throw new Error(`el tarball verificado de ${carpeta} no coincide con el índice o el commit`);
    }
    tarballs[carpeta] = archivo;
  }
  return tarballs;
}

/**
 * Documentos de `docs/` que van dentro del paquete `factura-hn` (lista de inclusión): solo lo que le sirve a quien
 * integra la librería. Quedan fuera, en el repositorio, los informes de calidad (`docs/calidad*`). verificar-dist
 * falla si el paquete trae algo fuera de esta lista.
 */
export const DOCS_PUBLICOS = [
  'api.md',
  'autoalojamiento.md',
  'cumplimiento.md',
  'errores.md',
  'guia-sdk.md',
  'normativa.md',
  'persistencia.md',
];
