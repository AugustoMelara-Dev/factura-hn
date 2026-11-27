// Avisos de dependencias de npm y Python con Trivy ya instalado y una caché suministrada.
// Uso: node scripts/avisos-offline.mjs <directorio de caché Trivy> (contiene db/trivy.db y db/metadata.json).
// El escaneo no actualiza la base, no resuelve dependencias por red y no escanea imágenes.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [directorio, ...resto] = process.argv.slice(2);
if (!directorio || resto.length) {
  console.error('Uso: node scripts/avisos-offline.mjs <directorio de caché Trivy>');
  process.exit(1);
}
const cache = resolve(directorio);
if (!['trivy.db', 'metadata.json'].every((archivo) => existsSync(join(cache, 'db', archivo)))) {
  console.error('La caché suministrada debe contener db/trivy.db y db/metadata.json; no se descargará una base.');
  process.exit(1);
}

const temporal = mkdtempSync(join(tmpdir(), 'fhn-avisos-'));
try {
  // pnpm 12 registra primero el gestor y luego el workspace, como documentos YAML separados.
  // Trivy recibe un solo documento: el del workspace (no los binarios del gestor).
  const lockfile = readFileSync(fileURLToPath(new URL('../pnpm-lock.yaml', import.meta.url)), 'utf8');
  const workspace = lockfile.split(/^---[ \t]*\r?$/m).filter((doc) => doc.trim()).at(-1);
  if (!/^importers:/m.test(workspace) || !/^snapshots:/m.test(workspace)) throw new Error('No se encontró el documento del workspace en el lockfile.');
  writeFileSync(join(temporal, 'pnpm-lock.yaml'), workspace.trimStart());
  copyFileSync(new URL('../clientes/python/requirements.txt', import.meta.url), join(temporal, 'requirements.txt'));
  const informe = join(temporal, 'avisos.json');
  const resultado = spawnSync('trivy', [
    'fs', '--cache-dir', cache, '--scanners', 'vuln', '--skip-db-update', '--skip-java-db-update',
    '--offline-scan', '--skip-version-check', '--disable-telemetry', '--exit-code', '2',
    '--include-dev-deps', '--format', 'json', '--list-all-pkgs', '--output', informe, '.',
  ], { cwd: temporal, stdio: 'inherit' });
  if (resultado.error) throw new Error('Se necesita el ejecutable Trivy en PATH con soporte de escaneo offline.');
  if (resultado.status !== 0 && resultado.status !== 2) throw new Error('Trivy no completó el escaneo offline.');
  const datos = JSON.parse(readFileSync(informe, 'utf8'));
  const resultados = (datos.Results ?? []).filter((r) => ['pnpm', 'pip'].includes(r.Type) && r.Packages?.length);
  if (!['pnpm', 'pip'].every((tipo) => resultados.some((r) => r.Type === tipo))) {
    throw new Error('Trivy no reconoció los paquetes de pnpm y Python; comprueba el soporte de ambos formatos.');
  }
  const avisos = resultados.flatMap((r) => r.Vulnerabilities ?? []);
  for (const a of avisos) console.log(`${a.Severity}: ${a.PkgName}@${a.InstalledVersion} (${a.VulnerabilityID})`);
  console.log(`Avisos en dependencias de npm y Python según la base suministrada: ${avisos.length}.`);
  process.exitCode = avisos.length || resultado.status === 2 ? 2 : 0;
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  rmSync(temporal, { recursive: true, force: true });
}
