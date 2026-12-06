// Enlaces firmados al PDF: los números son consecutivos, así que sin firma cualquiera podría recorrer
// /facturas/000-001-01-00000001, …02, … y bajar las facturas (nombre, RTN y montos) de todos los clientes.
// La firma incluye una caducidad (`exp`): un enlace filtrado deja de servir pasado el plazo. En tu aplicación,
// además, comprueba que el documento sea del usuario o del pedido de la sesión.
import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Vigencia del enlace: suficiente para abrirlo desde el correo, corta si se filtra. */
const VIGENCIA_MS = 7 * 24 * 60 * 60 * 1000;

function secreto(): string {
  const s = process.env.FHN_SECRETO_ENLACES;
  if (!s || s.length < 32) {
    throw new Error(
      'Falta FHN_SECRETO_ENLACES (al menos 32 caracteres aleatorios). Genera uno: ' +
        'FHN_SECRETO_ENLACES=$(node -e "console.log(crypto.randomUUID()+crypto.randomUUID())") en bash, o ' +
        '$env:FHN_SECRETO_ENLACES = node -e "console.log(crypto.randomUUID()+crypto.randomUUID())" en PowerShell.',
    );
  }
  return s;
}

const firma = (numero: string, exp: number) => createHmac('sha256', secreto()).update(`pdf:${numero}:${exp}`).digest('base64url');
/** SHA-256 en base64url: 43 caracteres sin relleno. */
const PATRON_FIRMA = /^[A-Za-z0-9_-]{43}$/;

export function enlacePDF(numero: string, ahora = Date.now()): string {
  const exp = ahora + VIGENCIA_MS;
  return `/facturas/${numero}?exp=${exp}&firma=${firma(numero, exp)}`;
}

export function firmaValida(numero: string, recibida: string | null, exp: string | null, ahora = Date.now()): boolean {
  if (!recibida || !PATRON_FIRMA.test(recibida) || !exp || !/^\d{1,16}$/.test(exp)) return false;
  const vence = Number(exp);
  if (!Number.isSafeInteger(vence) || vence <= ahora) return false;
  // Se decodifica base64url a bytes: comparar el texto tal cual trataría como distintas dos codificaciones
  // equivalentes (con o sin relleno) y no es la comparación que se firmó.
  const a = Buffer.from(firma(numero, vence), 'base64url');
  const b = Buffer.from(recibida, 'base64url');
  return a.length === b.length && timingSafeEqual(a, b);
}
