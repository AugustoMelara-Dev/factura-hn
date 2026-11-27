// Prueba de humo de la demostración pública en línea: crea un entorno de prueba, emite un documento por la API y lista
// las herramientas por el MCP remoto. Falla (código 1) con un mensaje claro en el primer paso que no responde lo
// esperado. No imprime la llave ni la URL del MCP del entorno (son credenciales, aunque de prueba).
//
// Uso: FHN_DEMO_API=https://factura-hn-demo-api.fly.dev node scripts/humo-demo.mjs
// Sin FHN_DEMO_API, no hay nada que probar: avisa y termina con 0. El entorno que crea vence solo a las 24 horas.
// Para una API propia, configura también FHN_DEMO_MCP_ORIGEN con el origen autorizado (sin /mcp).

const configurada = process.env.FHN_DEMO_API?.trim();
if (!configurada) {
  console.log('FHN_DEMO_API no está definida: no hay demostración en línea que probar.');
  process.exit(0);
}
const LIMITE_MS = 20_000;
let paso = 'configuración';
const fallar = (mensaje) => {
  console.error(`FALLÓ «${paso}»: ${mensaje}`);
  process.exit(1);
};
const leerUrl = (valor, nombre) => {
  let u;
  try {
    if (typeof valor !== 'string' || !/^https?:\/\/[^\\\s?#@]+$/i.test(valor)) throw new Error();
    u = new URL(valor);
  } catch {
    return fallar(`${nombre} no es una URL HTTP(S) válida sin credenciales, consulta ni fragmento.`);
  }
  const local = process.env.GITHUB_ACTIONS !== 'true' &&
    u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) fallar(`${nombre} debe usar HTTPS (HTTP solo para pruebas locales).`);
  return u;
};
const origen = (valor, nombre) => {
  const u = leerUrl(valor, nombre);
  if (u.pathname !== '/') fallar(`${nombre} debe ser un origen, sin ruta.`);
  return u.origin;
};
const base = origen(configurada, 'FHN_DEMO_API');
const mcpOficial = base === 'https://factura-hn-demo-api.fly.dev' ? 'https://factura-hn-demo-mcp.fly.dev' : undefined;
const origenMcp = origen(process.env.FHN_DEMO_MCP_ORIGEN?.trim() || mcpOficial, 'FHN_DEMO_MCP_ORIGEN');
const pedir = async (url, init = {}) => {
  try {
    return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(LIMITE_MS) });
  } catch {
    return fallar('sin respuesta válida (conexión, tiempo de espera o redirección).');
  }
};
const estadoEsperado = (r, estado) => {
  if (r.status !== estado) fallar(`esperaba HTTP ${estado} y llegó HTTP ${r.status}.`);
};
const esperar = async (r, estado) => {
  estadoEsperado(r, estado);
  try {
    return await r.text();
  } catch {
    return fallar('no se pudo leer la respuesta.');
  }
};
const leerJson = (texto) => {
  try {
    const valor = JSON.parse(texto ?? '');
    if (!valor || typeof valor !== 'object') throw new Error();
    return valor;
  } catch {
    return fallar('la respuesta no contiene un objeto JSON válido.');
  }
};
/** Un mensaje JSON-RPC de la respuesta del MCP, en JSON o en un flujo SSE. */
const mensajeMcp = (r, texto) => {
  const tipo = r.headers.get('content-type') ?? '';
  const crudo = tipo.includes('text/event-stream')
    ? texto.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).find(Boolean)
    : texto;
  return leerJson(crudo);
};

paso = 'salud de la API';
const salud = leerJson(await esperar(await pedir(`${base}/salud`), 200));
if (salud.ok !== true || salud.modo !== 'demo') fallar('la API no confirma que está sana y en modo demo.');
console.log('API sana y en modo demo.');

paso = 'crear un entorno de prueba';
const entorno = leerJson(await esperar(await pedir(`${base}/v1/demo/entornos`, { method: 'POST' }), 201));
if (typeof entorno.llave !== 'string' || !/^fhn_test_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/.test(entorno.llave)) {
  fallar('la respuesta no trae una llave de prueba con el formato esperado.');
}
if (!entorno.mcp?.url) fallar('la respuesta no trae mcp.url (¿falta FHN_DEMO_URL_MCP en la API?).');
const urlMcp = leerUrl(entorno.mcp.url, 'mcp.url');
if (urlMcp.origin !== origenMcp || !/^\/mcp\/fhnmcp_test_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/.test(urlMcp.pathname)) {
  fallar('mcp.url no apunta al origen configurado con una ruta de prueba válida.');
}
console.log('Entorno de prueba creado.');

paso = 'emitir una factura por la API';
const doc = leerJson(await esperar(await pedir(`${base}/v1/documentos`, {
  method: 'POST',
  headers: { authorization: `Bearer ${entorno.llave}`, 'content-type': 'application/json', 'idempotency-key': `humo-${Date.now()}` },
  body: JSON.stringify({
    establecimiento: '000', puntoEmision: '001',
    documento: { tipoDocumento: '01', lineas: [{ descripcion: 'Prueba de humo', cantidad: 1, precioUnitario: '57.50' }] },
  }),
}), 201)).documento;
if (doc?.modo !== 'prueba' || typeof doc.cai !== 'string' || !doc.cai.startsWith('DEMO00-NO-VALIDO-')) {
  fallar('el documento no confirma el modo de prueba y el CAI ficticio.');
}
console.log('Factura de prueba emitida (CAI ficticio).');

paso = 'salud del MCP remoto';
const saludMcp = leerJson(await esperar(await pedir(new URL('/salud', origenMcp)), 200));
if (saludMcp.ok !== true) fallar('el MCP no confirma que está sano.');

const cabeceras = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
paso = 'abrir una sesión en el MCP remoto';
const ini = await pedir(urlMcp, {
  method: 'POST', headers: cabeceras,
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'humo-demo', version: '1' } } }),
});
const mIni = mensajeMcp(ini, await esperar(ini, 200));
if (!mIni.result?.serverInfo) fallar('initialize no devolvió serverInfo.');
const sesion = ini.headers.get('mcp-session-id');
if (!sesion) fallar('initialize no devolvió Mcp-Session-Id.');
const protocolo = mIni.result.protocolVersion;
if (typeof protocolo !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(protocolo)) fallar('initialize no devolvió una versión de protocolo válida.');
const enSesion = { ...cabeceras, 'mcp-session-id': sesion, 'mcp-protocol-version': protocolo };
estadoEsperado(await pedir(urlMcp, { method: 'POST', headers: enSesion, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }), 202);

paso = 'listar las herramientas del MCP remoto';
const lista = await pedir(urlMcp, { method: 'POST', headers: enSesion, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
const herramientas = mensajeMcp(lista, await esperar(lista, 200)).result?.tools;
if (!Array.isArray(herramientas) || !herramientas.some((t) => t?.name === 'emitir_factura')) fallar('el MCP no ofrece emitir_factura.');
console.log(`MCP remoto: ${herramientas.length} herramientas.`);

paso = 'cerrar la sesión del MCP';
const cierre = await pedir(urlMcp, { method: 'DELETE', headers: enSesion });
if (!cierre.ok) fallar(`el cierre respondió HTTP ${cierre.status}.`);
await cierre.body?.cancel().catch(() => fallar('no se pudo cerrar la respuesta.'));
console.log('Demostración en línea: todo responde.');
