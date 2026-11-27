/** URL base para enviar la llave de caja de ejemplo: HTTPS o HTTP en el propio equipo. */
export function urlApi(configurada = 'http://127.0.0.1:8787'): string {
  const mensaje = 'FHN_API_URL debe ser una URL HTTPS directa o HTTP de loopback, sin credenciales, consulta ni fragmento.';
  let url: URL;
  try {
    url = new URL(configurada);
  } catch {
    throw new Error(mensaje);
  }
  const local = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new Error(mensaje);
  }
  return url.href.replace(/\/+$/, '');
}
