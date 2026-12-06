#!/usr/bin/env node
/**
 * `npx factura-hn`: la primera factura de prueba en un minuto, sin CAI real ni base de datos.
 *
 *   npx factura-hn demo     emite una factura de prueba y escribe factura-demo.html
 *   npx factura-hn init     crea emitir.mjs y emisor.json en el directorio actual
 */
import {
  accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { crearFacturadorDemo, LEYENDA_PRUEBA } from './demo';
import { esErrorValidacion } from './documento';
import { formatearMonto } from './dinero';
import { renderizarHTML, renderizarTexto } from './render';

const GUIA = 'https://github.com/AugustoMelara-Dev/factura-hn/blob/main/docs/guia-sdk.md';

function version(): string {
  try {
    const j = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return j.version ?? 'desconocida';
  } catch {
    return 'desconocida';
  }
}

const AYUDA = `factura-hn: facturación para Honduras (Acuerdo 481-2017). Proyecto independiente, no afiliado al SAR.

Uso: npx factura-hn <comando>

Comandos:
  demo              Emite al instante una factura de prueba (CAI ficticio, en memoria), imprime el
                    ticket y escribe factura-demo.html en este directorio (si ya existe,
                    factura-demo-2.html, y así: nunca sobrescribe).
  init, iniciar     Crea emitir.mjs (un ejemplo que emite y guarda factura.html) y emisor.json (datos
                    ficticios del negocio) en este directorio, sin preguntas. Si ya existen con otro
                    contenido, no toca nada; --forzar los reemplaza (solo archivos regulares).
  ayuda, --help     Muestra esta ayuda. Con un comando (npx factura-hn init --help, o ayuda init),
                    la de ese comando.
  version           Muestra la versión.

Los documentos de prueba llevan la leyenda «${LEYENDA_PRUEBA}».
Guía: ${GUIA}
`;

/** La ayuda de cada comando: `npx factura-hn <comando> --help` o `npx factura-hn ayuda <comando>`. */
const AYUDA_COMANDO: Record<string, string> = {
  demo: `Uso: npx factura-hn demo

Emite al instante una factura de prueba (CAI ficticio, en memoria), imprime el ticket y escribe
factura-demo.html en este directorio (si ya existe, factura-demo-2.html, y así: nunca sobrescribe).
No lleva opciones.

Los documentos de prueba llevan la leyenda «${LEYENDA_PRUEBA}».
Guía: ${GUIA}
`,
  init: `Uso: npx factura-hn init [--forzar]     (alias: iniciar)

Crea emitir.mjs (un ejemplo que emite y guarda factura.html) y emisor.json (datos ficticios del
negocio) en este directorio, sin preguntas. Si ya existen con otro contenido, no toca nada.

Opciones:
  --forzar   Reemplaza emitir.mjs y emisor.json con el ejemplo, solo si son archivos regulares
             (no carpetas ni enlaces). Antes comprueba que puede escribir los dos: si no puede
             con alguno, no reemplaza ninguno.

Después: node emitir.mjs. Guía: ${GUIA}
`,
};
AYUDA_COMANDO.iniciar = AYUDA_COMANDO.init!;

const PIDE_AYUDA = new Set(['--help', '-h', '--ayuda']);

const EMISOR_PLANTILLA = {
  _instrucciones:
    'Datos FICTICIOS de ejemplo. Antes de emitir de verdad, cámbialos por los de tu negocio tal como están en tu RTN ' +
    'y en tu contrato de adhesión (Reglamento Art. 10 num. 1). Las claves que empiezan con _ no se leen.',
  rtn: '99990000000001',
  razonSocial: 'Mi Negocio de Ejemplo S. de R.L.',
  nombreComercial: 'Mi Negocio',
  direccionCasaMatriz: 'Barrio El Centro, Ciudad Ejemplo',
  direccionEstablecimiento: 'Barrio El Centro, Ciudad Ejemplo',
  telefono: '0000-0001',
  correo: 'ventas@ejemplo.example',
};

const EMITIR_MJS = `// Emite una factura DE PRUEBA con factura-hn y la guarda en factura.html.
// Ejecuta: node emitir.mjs
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { AlmacenFiscalMemoria, crearFacturador, esErrorValidacion, formatearMonto, renderizarHTML, renderizarTexto } from 'factura-hn';
import { autorizacionDemo } from 'factura-hn/demo';

// 1. Los datos de tu negocio (Reglamento Art. 10 num. 1). Cámbialos en emisor.json; las claves con _ no se leen.
let datos;
try {
  datos = JSON.parse(readFileSync(new URL('./emisor.json', import.meta.url), 'utf8'));
} catch (e) {
  if (e?.code === 'ENOENT') {
    console.error('No está emisor.json en esta carpeta: créalo con npx factura-hn init (y cambia sus datos por los de tu negocio).');
    process.exit(1);
  }
  if (!(e instanceof SyntaxError)) throw e;
  console.error(\`emisor.json no es JSON válido (\${e.message}). Revisa las comillas dobles, las comas entre campos (sin coma después del último) y las llaves; o bórralo y vuelve a crearlo con: npx factura-hn init --forzar\`);
  process.exit(1);
}
const emisor = Object.fromEntries(Object.entries(datos).filter(([clave]) => !clave.startsWith('_')));

// 2. El almacén fiscal: reserva cada número y guarda los documentos. En memoria para probar: se pierde al terminar,
//    así que cada vez que corres este archivo la numeración empieza otra vez en 00000001. En producción,
//    AlmacenSQLite (@factura-hn/sqlite) o AlmacenPostgres (@factura-hn/postgres), que guardan la serie.
//    Un dato que no sirve (en emisor.json o en la venta) lanza ErrorValidacion: se muestra su mensaje, sin la pila.
let factura;
try {
  const facturador = crearFacturador({ almacen: new AlmacenFiscalMemoria(), emisor, establecimiento: '000', puntoEmision: '001' });

  // 3. La autorización (CAI). Esta es FICTICIA y de prueba: cada documento sale con la leyenda
  //    «${LEYENDA_PRUEBA}». En producción, registra una vez la de tu resolución del SAR.
  await facturador.registrarAutorizacion(autorizacionDemo());

  // 4. Una venta. Los montos van como texto, con punto decimal.
  factura = await facturador.emitir({
    preciosIncluyenISV: true,
    lineas: [{ descripcion: 'Café molido 1 lb', cantidad: '2', precioUnitario: '115.00' }],
  });
} catch (e) {
  if (!esErrorValidacion(e)) throw e;
  console.error(\`No se emitió: \${e.message}\\nCorrige emisor.json (o vuelve al ejemplo con: npx factura-hn init --forzar).\`);
  process.exit(1);
}

// No sobrescribe: si factura.html ya existe, usa factura-2.html, factura-3.html…
const html = renderizarHTML(factura);
let archivo;
for (let n = 1; ; n++) {
  archivo = n === 1 ? 'factura.html' : \`factura-\${n}.html\`;
  if (lstatSync(archivo, { throwIfNoEntry: false })) continue;
  try {
    writeFileSync(archivo, html, { flag: 'wx' });
    break;
  } catch (e) {
    if (e.code !== 'EEXIST' && e.code !== 'EISDIR') throw e;
  }
}
console.log(renderizarTexto(factura));
console.log(\`\${factura.nombreDocumento} \${factura.numero} por L \${formatearMonto(factura.totales.total)}: abre \${archivo} en el navegador.\`);
console.log('El almacén es en memoria: cada vez que corres este archivo la numeración empieza otra vez en 00000001.');
`;

/** Crea un HTML sin abrir ni seguir destinos existentes, incluso enlaces rotos. */
function escribirHTMLNuevo(dir: string, contenido: string): string {
  for (let n = 1; ; n++) {
    const ruta = join(dir, n === 1 ? 'factura-demo.html' : `factura-demo-${n}.html`);
    if (estadoArchivo(ruta)) continue;
    try {
      writeFileSync(ruta, contenido, { flag: 'wx' });
      return ruta;
    } catch (e) {
      const codigo = (e as NodeJS.ErrnoException).code;
      if (codigo !== 'EEXIST' && codigo !== 'EISDIR') throw e;
    }
  }
}

async function demo(dir: string): Promise<void> {
  const facturador = await crearFacturadorDemo();
  const factura = await facturador.emitir({
    preciosIncluyenISV: true,
    lineas: [
      { descripcion: 'Café molido 1 lb', cantidad: '2', precioUnitario: '115.00' },
      { descripcion: 'Pan dulce', cantidad: '3', precioUnitario: '23.00' },
    ],
  });
  const ruta = escribirHTMLNuevo(dir, renderizarHTML(factura));
  console.log(renderizarTexto(factura));
  console.log(`Emitida la ${factura.nombreDocumento} de prueba ${factura.numero} por L ${formatearMonto(factura.totales.total)}.`);
  console.log(`Se escribió ${ruta}: ábrelo en el navegador para verla o imprimirla.`);
  console.log(`
Siguientes pasos:
  1. npm install factura-hn  instala el SDK en este proyecto (emitir.mjs lo importa)
  2. npx factura-hn init     crea emitir.mjs y emisor.json en este directorio
  3. node emitir.mjs         emite con tus datos (en emisor.json) y escribe factura.html
  4. Para emitir de verdad: registra el CAI de tu resolución del SAR y usa un almacén que guarde
     (@factura-hn/sqlite o @factura-hn/postgres). Guía: ${GUIA}`);
}

/**
 * Si `node emitir.mjs` encontrará `factura-hn` desde `dir`: un `import` de ESM lo busca en `node_modules` de la
 * carpeta y de las de arriba (no en NODE_PATH, como `require`).
 */
function instaladoEn(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, 'node_modules', 'factura-hn', 'package.json'))) return true;
    if (dirname(d) === d) return false;
  }
}

/** El comando que instala factura-hn con el gestor de paquetes que ya usa el proyecto (npm si no hay otro). */
function comandoInstalar(dir: string): string {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, 'pnpm-lock.yaml'))) return 'pnpm add factura-hn';
    if (existsSync(join(d, 'yarn.lock'))) return 'yarn add factura-hn';
    if (existsSync(join(d, 'bun.lock')) || existsSync(join(d, 'bun.lockb'))) return 'bun add factura-hn';
    if (existsSync(join(d, 'package-lock.json')) || dirname(d) === d) return 'npm install factura-hn';
  }
}

const estadoArchivo = (ruta: string) => lstatSync(ruta, { bigint: true, throwIfNoEntry: false });

function mismoArchivo(actual: BigIntStats | undefined, esperado: BigIntStats): actual is BigIntStats {
  return actual !== undefined && actual.dev === esperado.dev && actual.ino === esperado.ino;
}

function verificarOriginal(ruta: string, actual: BigIntStats | undefined, anterior: BigIntStats): void {
  if (!mismoArchivo(actual, anterior) || actual.size !== anterior.size || actual.mtimeNs !== anterior.mtimeNs) {
    throw new Error(`Cambió ${ruta} durante init.`);
  }
}

function guardarRespaldo(ruta: string, respaldo: string, anterior: BigIntStats): void {
  // Comprueba el archivo abierto sin truncarlo y respeta sus permisos de escritura.
  const fd = openSync(ruta, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    verificarOriginal(ruta, fstatSync(fd, { bigint: true }), anterior);
    writeFileSync(respaldo, readFileSync(fd), { flag: 'wx', mode: 0o600 });
    chmodSync(respaldo, Number(anterior.mode & 0o777n));
  } finally {
    closeSync(fd);
  }
}

function init(dir: string, forzar: boolean): number {
  const carpeta = realpathSync(dir);
  const reserva = join(carpeta, '.factura-hn-init.lock');
  try {
    mkdirSync(reserva, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    console.error(`Ya existe ${reserva}. Si otra inicialización está en curso, espera a que termine. ` +
      'Si quedó tras una interrupción, revisa las plantillas y los respaldos antes de retirar la reserva vacía.');
    return 1;
  }
  try {
    return escribirPlantillas(carpeta, forzar);
  } finally {
    rmdirSync(reserva);
  }
}

function escribirPlantillas(dir: string, forzar: boolean): number {
  const plantillas: Array<[string, string]> = [
    ['emitir.mjs', EMITIR_MJS],
    ['emisor.json', JSON.stringify(EMISOR_PLANTILLA, null, 2) + '\n'],
  ];
  // Un archivo regular igual al que se crearía no estorba: init se puede correr dos veces. Cualquier otra cosa con
  // ese nombre (un archivo distinto, una carpeta, un enlace, aunque esté roto) cuenta como existente.
  const archivos = plantillas.map(([nombre, contenido]) => {
    const ruta = join(dir, nombre);
    const anterior = estadoArchivo(ruta);
    let estado: 'nuevo' | 'igual' | 'distinto' = anterior ? 'distinto' : 'nuevo';
    if (anterior?.isFile()) {
      try {
        if (readFileSync(ruta, 'utf8') === contenido) estado = 'igual';
      } catch {
        // Si no se puede leer, no se da por igual.
      }
    }
    return { nombre, contenido, ruta, anterior, estado };
  });
  const conEstado = (e: string) => archivos.filter((a) => a.estado === e).map((a) => a.nombre);
  const distintos = conEstado('distinto');
  if (distintos.length && !forzar) {
    const verbo = distintos.length > 1 ? 'existen' : 'existe';
    console.error(
      `Ya ${verbo} ${distintos.join(' y ')} en ${dir}, con otro contenido: no se tocó nada.\n` +
        '--forzar reemplaza emitir.mjs y emisor.json con el ejemplo: npx factura-hn init --forzar\n' +
        'O corre init en una carpeta vacía.',
    );
    return 1;
  }
  const irregular = archivos.find((a) => a.anterior !== undefined && !a.anterior.isFile());
  if (irregular) {
    console.error(`No se reemplaza ${irregular.nombre}: no es un archivo regular. No se tocó nada.`);
    return 1;
  }
  // Primero se comprueba que se puede escribir cada archivo que cambia: o se reemplazan todos, o ninguno.
  for (const { ruta, anterior, estado } of archivos) {
    if (estado === 'igual') continue;
    try {
      accessSync(anterior ? ruta : dir, constants.W_OK);
    } catch {
      console.error(
        `No se pudo escribir ${ruta}: no hay permiso (archivo de solo lectura o carpeta ajena). No se cambió ningún archivo.\n` +
          'Quita la protección contra escritura de ese archivo, o corre init en una carpeta tuya.',
      );
      return 1;
    }
  }
  const existentes = archivos.filter((a) => a.estado === 'distinto');

  // Prepara todas las sustituciones antes de publicar. Renombrar evita truncar enlaces duros.
  // Como el sistema no publica ambos nombres juntos, conserva respaldos hasta completar los dos.
  const temporal = existentes.length ? mkdtempSync(join(dir, '.factura-hn-init-')) : undefined;
  const publicar: Array<{ ruta: string; anterior: BigIntStats; nuevo: string; respaldo: string }> = [];
  const publicados: Array<{ ruta: string; nuevo: BigIntStats; respaldo?: string }> = [];
  let conservarRespaldo = false;
  try {
    for (const { nombre, contenido, ruta, anterior } of existentes) {
      if (!temporal || !anterior) continue;
      const nuevo = join(temporal, nombre);
      const respaldo = join(temporal, `${nombre}.original`);
      guardarRespaldo(ruta, respaldo, anterior);
      writeFileSync(nuevo, contenido, { flag: 'wx' });
      chmodSync(nuevo, Number(anterior.mode & 0o777n));
      publicar.push({ ruta, anterior, nuevo, respaldo });
    }
    for (const { ruta, anterior, contenido } of archivos) {
      if (anterior) continue;
      const fd = openSync(ruta, 'wx');
      try {
        publicados.push({ ruta, nuevo: fstatSync(fd, { bigint: true }) });
        writeFileSync(fd, contenido);
      } finally {
        closeSync(fd);
      }
    }
    for (const { ruta, anterior, nuevo, respaldo } of publicar) {
      verificarOriginal(ruta, estadoArchivo(ruta), anterior);
      const estadoNuevo = lstatSync(nuevo, { bigint: true });
      renameSync(nuevo, ruta);
      publicados.push({ ruta, nuevo: estadoNuevo, respaldo });
    }
  } catch (e) {
    for (const { ruta, nuevo, respaldo } of publicados.reverse()) {
      try {
        if (!mismoArchivo(estadoArchivo(ruta), nuevo)) {
          throw new Error(`Cambió ${ruta} durante init.`);
        }
        if (respaldo) renameSync(respaldo, ruta);
        else unlinkSync(ruta);
      } catch (error) {
        conservarRespaldo ||= respaldo !== undefined;
        console.error(`No se pudo revertir ${ruta}: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (conservarRespaldo) console.error(`Se conservaron los respaldos en ${temporal}.`);
    throw e;
  } finally {
    if (temporal && !conservarRespaldo) {
      try {
        rmSync(temporal, { recursive: true, force: true });
      } catch (error) {
        console.error(`No se pudo limpiar ${temporal}: ${error instanceof Error ? error.message : error}`);
      }
    }
  }
  const nuevos = conEstado('nuevo');
  const iguales = conEstado('igual');
  if (!nuevos.length && !distintos.length) {
    console.log(`Ya estaban emitir.mjs y emisor.json en ${dir} (sin cambios).`);
  } else {
    const hecho = [
      ...(nuevos.length ? [`creé ${nuevos.join(' y ')}`] : []),
      ...(distintos.length ? [`reemplacé ${distintos.join(' y ')} con el ejemplo`] : []),
    ].join(' y ');
    const sinCambios = iguales.length ? `; ${iguales.join(' y ')} ya estaba igual` : '';
    console.log(`Listo: ${hecho} en ${dir}${sinCambios} (modo de prueba, CAI ficticio).`);
  }
  if (instaladoEn(dir)) {
    console.log('Ahora corre: node emitir.mjs');
    console.log(`Para emitir de verdad, cambia emisor.json por los datos de tu negocio y registra tu CAI. Guía: ${GUIA}`);
  } else {
    // npx trae factura-hn solo para este comando: emitir.mjs lo importa, así que se instala en el proyecto.
    console.log(`Ahora corre: ${comandoInstalar(dir)}`);
    console.log('Y después:   node emitir.mjs');
  }
  return 0;
}

/** Versión mínima de Node (la de `engines` del paquete). */
const NODE_MINIMO = 20;

/** El mensaje para quien corre la CLI en un Node anterior al mínimo, o null. */
function problemaDeNode(version: string): string | null {
  const mayor = Number.parseInt(version.split('.')[0] ?? '', 10);
  if (!(mayor < NODE_MINIMO)) return null;
  return `factura-hn necesita Node ${NODE_MINIMO} o más reciente, y tienes ${version}. Instala la versión LTS de https://nodejs.org y vuelve a correr el comando.`;
}

const COMANDOS = new Set(['demo', 'init', 'iniciar', 'ayuda', '--help', '-h', '--ayuda', 'help', 'version', '--version', '-v']);

export async function principal(args: string[], dir = process.cwd()): Promise<number> {
  const node = problemaDeNode(process.versions.node);
  if (node) {
    console.error(node);
    return 1;
  }
  const [comando = 'ayuda', ...resto] = args;
  // Ayuda de un comando: «init --help», «demo -h», «ayuda init».
  const ayudaDe = AYUDA_COMANDO[comando];
  if (ayudaDe && resto.some((o) => PIDE_AYUDA.has(o))) {
    console.log(ayudaDe);
    return 0;
  }
  if ((comando === 'ayuda' || PIDE_AYUDA.has(comando) || comando === 'help') && resto.length === 1 && AYUDA_COMANDO[resto[0]!]) {
    console.log(AYUDA_COMANDO[resto[0]!]);
    return 0;
  }
  const opciones = new Set(resto);
  // Solo init acepta una opción (--forzar). Cualquier otra, o una errata, es un error: no se adivina.
  const validas = comando === 'init' || comando === 'iniciar' ? ['--forzar'] : [];
  const desconocida = resto.find((o) => !validas.includes(o));
  if (desconocida !== undefined && COMANDOS.has(comando)) {
    const pista = desconocida === '--force' ? ' ¿Quisiste decir --forzar?' : '';
    console.error(
      `Opción desconocida para ${comando}: «${desconocida}».${pista} ` +
        (validas.length ? `La única opción es ${validas.join(', ')}.` : 'Este comando no lleva opciones.') + '\n',
    );
    console.error(AYUDA);
    return 1;
  }
  switch (comando) {
    case 'demo':
      await demo(dir);
      return 0;
    case 'init':
    case 'iniciar':
      return init(dir, opciones.has('--forzar'));
    case 'ayuda':
    case '--help':
    case '-h':
    case '--ayuda':
    case 'help':
      console.log(AYUDA);
      return 0;
    case 'version':
    case '--version':
    case '-v':
      console.log(version());
      return 0;
    default:
      console.error(`Comando desconocido: «${comando}». Los comandos son demo, init (o iniciar), ayuda y version.\n`);
      console.error(AYUDA);
      return 1;
  }
}

principal(process.argv.slice(2)).then(
  (codigo) => {
    process.exitCode = codigo;
  },
  (e: unknown) => {
    const codigo = (e as { code?: unknown } | null)?.code;
    if (esErrorValidacion(e)) console.error(e.message);
    else if (codigo === 'EACCES' || codigo === 'EPERM' || codigo === 'EROFS') {
      const ruta = (e as { path?: unknown }).path;
      console.error(
        `No se pudo escribir ${typeof ruta === 'string' ? ruta : 'en esta carpeta'}: no hay permiso. ` +
          'Corre el comando en una carpeta tuya (p. ej. una carpeta nueva en tu escritorio), o cierra el programa que tenga abierto el archivo.',
      );
    } else console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
