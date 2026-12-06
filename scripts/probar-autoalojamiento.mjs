#!/usr/bin/env node
// Corre, tal como están escritos, los bloques de docs/autoalojamiento.md con Docker Compose, de punta a punta:
//   1. «Probar en 5 minutos»: levanta la demostración y emite con la llave del demo (factura.pdf).
//   2. «Poner en marcha un negocio» (docker-compose.negocio.yml, .env con contraseñas, volumen nuevo): el script de
//      inicio crea fhn_api con su contraseña, `operador` prepara la base y la API corre como fhn_api, sin la URL del
//      dueño. La llave admin sale de `operador`.
//   3. «Respaldos»: respalda el negocio, borra todo (down -v) y restaura en una instalación nueva; la API debe
//      arrancar con los mismos datos y la llave admin de antes.
// Usa un proyecto Compose propio y lo baja con `down -v` al terminar (pase o falle). Necesita Docker y bash.
//   node scripts/probar-autoalojamiento.mjs            (proyecto fhn-prueba-autoalojamiento, puerto 8787)
//   COMPOSE_PROJECT_NAME=fhn-otro FHN_PUERTO=8811 node scripts/probar-autoalojamiento.mjs
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROYECTO = process.env.COMPOSE_PROJECT_NAME || 'fhn-prueba-autoalojamiento';
const PUERTO = process.env.FHN_PUERTO || '8787';
const env = { ...process.env, COMPOSE_PROJECT_NAME: PROYECTO, FHN_PUERTO: PUERTO };
const ENV_ARCHIVO = join(RAIZ, '.env');
if (existsSync(ENV_ARCHIVO)) throw new Error(`Ya existe ${ENV_ARCHIVO}: esta prueba lo escribiría. Muévelo antes.`);

/** Bloques ```bash y ```yaml de la guía, en orden. */
export function bloquesDe(texto) {
  return [...texto.replace(/\r\n/g, '\n').matchAll(/^( *)```(bash|yaml)\n([\s\S]*?)^ *```/gm)].map((m) => ({
    lenguaje: m[2],
    codigo: m[3].split('\n').map((l) => l.slice(m[1].length)).join('\n'),
  }));
}
const bloques = bloquesDe(readFileSync(join(RAIZ, 'docs', 'autoalojamiento.md'), 'utf8'));
const bloque = (lenguaje, prueba, nombre) => {
  const b = bloques.find((x) => x.lenguaje === lenguaje && prueba(x.codigo));
  if (!b) throw new Error(`No encuentro en docs/autoalojamiento.md el bloque «${nombre}».`);
  return b.codigo;
};

const sh = (codigo, { capturar = false, entorno = {} } = {}) => {
  // Solo cambia lo que depende del equipo: el puerto publicado.
  const script = `set -eo pipefail\n${codigo.replaceAll('127.0.0.1:8787', `127.0.0.1:${PUERTO}`)}`;
  console.log(`\n$ ${codigo.trim().split('\n').join('\n$ ')}`);
  return execFileSync('bash', ['-c', script], {
    cwd: RAIZ,
    env: { ...env, ...entorno },
    encoding: 'utf8',
    stdio: capturar ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
};
const sql = (consulta) =>
  execFileSync('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'postgres', '-d', 'factura_hn', '-tAc', consulta], { cwd: RAIZ, env, encoding: 'utf8' }).trim();
const esperar = (cond, msg) => {
  if (!cond) throw new Error(msg);
  console.log(`ok: ${msg}`);
};
const http = async (ruta, llave) => {
  // Docker Desktop puede tardar un momento en abrir el puerto publicado después de `up --wait`.
  for (let i = 0; i < 30; i++) {
    try {
      await fetch(`http://127.0.0.1:${PUERTO}/salud`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const r = await fetch(`http://127.0.0.1:${PUERTO}${ruta}`, { headers: llave ? { authorization: `Bearer ${llave}` } : {} });
  return { estado: r.status, cuerpo: await r.text() };
};

const probar = bloque('bash', (c) => c.includes('git clone'), 'Probar en 5 minutos');
const emitir = bloque('bash', (c) => c.includes('--data-binary @packages/api/ejemplos/factura.json'), 'los tres pasos');
const dotenv = bloque('bash', (c) => c.includes('POSTGRES_PASSWORD='), '.env');
const arrancarNegocio = bloque('bash', (c) => c.includes('docker-compose.negocio.yml up -d --wait db') && c.includes('operador'), 'primer arranque del negocio');
const llaveAdmin = bloque('bash', (c) => c.includes('llave crear local --rol admin --nombre Administración'), 'crea la llave admin');
const respaldar = bloque('bash', (c) => c.includes('pg_dump'), 'respaldo diario');
const restaurar = bloque('bash', (c) => c.includes('pg_restore'), 'restaurar en una instalación nueva');
const borrarTemporales = () => {
  for (const f of readdirSync(RAIZ)) if (/^respaldo-.*\.dump$/.test(f) || f === 'factura.pdf') rmSync(join(RAIZ, f));
};
const filas = () => sql("SELECT (SELECT count(*) FROM fhn_documentos) || '/' || (SELECT count(*) FROM api_llaves) || '/' || (SELECT count(*) FROM fhn_series)");

let fallo = null;
try {
  sh('docker compose down -v --remove-orphans');

  // --- 1. Probar ---
  sh(probar.split('\n').filter((l) => !/^(git clone|cd )/.test(l)).join('\n'));
  sh(`${emitir}\necho "$LLAVE"`, { capturar: true });
  esperar(readFileSync(join(RAIZ, 'factura.pdf')).subarray(0, 5).toString() === '%PDF-', 'los tres pasos dejan factura.pdf');
  const log = execFileSync('docker', ['compose', 'logs', 'api'], { cwd: RAIZ, env, encoding: 'utf8' });
  esperar(log.includes(`en http://localhost:${PUERTO} `), `el log de la API da la URL de tu equipo (http://localhost:${PUERTO})`);
  esperar(Number(sql('SELECT count(*) FROM fhn_documentos')) >= 1, 'la demostración emitió');
  sh('docker compose down -v --remove-orphans');

  // --- 2. Un negocio, con contraseñas, sobre un volumen nuevo ---
  const claves = { POSTGRES_PASSWORD: randomBytes(18).toString('base64url'), FHN_API_PASSWORD: randomBytes(18).toString('base64url') };
  claves.DATABASE_URL = `postgres://fhn_api:${claves.FHN_API_PASSWORD}@db:5432/factura_hn`;
  claves.FHN_CLAVE_CIFRADO = randomBytes(32).toString('base64');
  writeFileSync(
    ENV_ARCHIVO,
    dotenv.replace(/^(\w+)=.*$/gm, (_, k) => {
      if (!(k in claves)) throw new Error(`El .env de la guía pide ${k}, que esta prueba no conoce.`);
      return `${k}=${claves[k]}`;
    }),
  );
  const dueño = { FHN_MIGRAR_URL: `postgres://postgres:${claves.POSTGRES_PASSWORD}@db:5432/factura_hn` };
  sh(arrancarNegocio, { entorno: dueño });
  esperar(sql("SELECT rolpassword IS NOT NULL FROM pg_authid WHERE rolname = 'fhn_api'") === 't', 'el script de inicio creó fhn_api con contraseña');
  esperar(sql("SELECT rolsuper OR rolbypassrls OR rolcreaterole FROM pg_roles WHERE rolname = 'fhn_api'") === 'f', 'fhn_api no tiene privilegios de dueño');
  esperar((await http('/salud')).estado === 200, 'el negocio responde /salud 200');
  esperar(sql("SELECT count(*) FROM pg_stat_activity WHERE usename = 'fhn_api'") !== '0', 'la API está conectada como fhn_api');
  // Por la red (client_addr) solo llegan los otros contenedores; psql de estas comprobaciones va por el socket.
  esperar(sql("SELECT count(*) FROM pg_stat_activity WHERE usename = 'postgres' AND client_addr IS NOT NULL") === '0', 'nadie está conectado como dueño por la red');
  const urlDueño = execFileSync('docker', ['compose', 'exec', '-T', 'api', 'printenv', 'FHN_MIGRAR_URL'], { cwd: RAIZ, env, encoding: 'utf8' }).trim();
  esperar(urlDueño === '', 'el contenedor de la API no recibe la URL del dueño');
  const salida = sh(llaveAdmin, { capturar: true, entorno: dueño });
  const admin = /\bfhn_live_[0-9a-f]+_[A-Za-z0-9_-]+/.exec(salida)?.[0];
  esperar(Boolean(admin), 'operador imprime la llave admin del negocio');
  esperar((await http('/v1/sesion', admin)).estado === 200, 'la llave admin abre sesión');
  const antes = filas();

  // --- 3. Respaldo y restauración en una instalación nueva ---
  sh(respaldar);
  const respaldo = readdirSync(RAIZ).find((f) => /^respaldo-\d{4}-\d{2}-\d{2}\.dump$/.test(f));
  esperar(Boolean(respaldo), `el respaldo quedó en ${respaldo}`);
  sh('docker compose -f docker-compose.yml -f docker-compose.negocio.yml down -v --remove-orphans');
  sh(restaurar.replaceAll('respaldo-AAAA-MM-DD.dump', respaldo), { entorno: dueño });
  esperar((await http('/salud')).estado === 200, 'tras restaurar, /salud responde 200');
  esperar(filas() === antes, `los documentos, llaves y series restaurados son los mismos (${antes})`);
  esperar((await http('/v1/sesion', admin)).estado === 200, 'la llave admin de antes sigue valiendo');
} catch (e) {
  fallo = e;
  try {
    sh('docker compose logs --tail 40 api');
  } catch {}
} finally {
  try {
    sh('docker compose -f docker-compose.yml -f docker-compose.negocio.yml --profile operador down -v --remove-orphans', {
      entorno: { POSTGRES_PASSWORD: 'x', FHN_API_PASSWORD: 'x', DATABASE_URL: 'x', FHN_CLAVE_CIFRADO: 'x' },
    });
  } catch (e) {
    fallo ??= e;
  }
  rmSync(ENV_ARCHIVO, { force: true });
  borrarTemporales();
}
if (fallo) {
  console.error(`\nFALLÓ: ${fallo.message}`);
  process.exit(1);
}
console.log('\nautoalojamiento: todos los bloques corren tal cual.');
