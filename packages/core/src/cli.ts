#!/usr/bin/env node
/**
 * `npx factura-hn`: la primera factura de prueba en un minuto, sin CAI real ni base de datos.
 *
 *   npx factura-hn demo     emite una factura de prueba y escribe factura-demo.html
 *   npx factura-hn init     crea emitir.mjs y emisor.json en el directorio actual
 */
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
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
                    ficticios del negocio) en este directorio. Solo --forzar reemplaza archivos regulares.
  ayuda, --help     Muestra esta ayuda.
  version           Muestra la versión.

Los documentos de prueba llevan la leyenda «${LEYENDA_PRUEBA}».
Guía: ${GUIA}
`;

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
import { AlmacenFiscalMemoria, crearFacturador, formatearMonto, renderizarHTML, renderizarTexto } from 'factura-hn';
import { autorizacionDemo } from 'factura-hn/demo';

// 1. Los datos de tu negocio (Reglamento Art. 10 num. 1). Cámbialos en emisor.json; las claves con _ no se leen.
let datos;
try {
  datos = JSON.parse(readFileSync(new URL('./emisor.json', import.meta.url), 'utf8'));
} catch (e) {
  if (!(e instanceof SyntaxError)) throw e;
  console.error(\`emisor.json no es JSON válido (\${e.message}). Revisa las comillas dobles, las comas entre campos (sin coma después del último) y las llaves; o bórralo y vuelve a crearlo con: npx factura-hn init --forzar\`);
  process.exit(1);
}
const emisor = Object.fromEntries(Object.entries(datos).filter(([clave]) => !clave.startsWith('_')));

// 2. El almacén fiscal: reserva cada número y guarda los documentos. En memoria para probar: se pierde al terminar,
//    así que cada vez que corres este archivo la numeración empieza otra vez en 00000001. En producción,
//    AlmacenSQLite (@factura-hn/sqlite) o AlmacenPostgres (@factura-hn/postgres), que guardan la serie.
const facturador = crearFacturador({ almacen: new AlmacenFiscalMemoria(), emisor, establecimiento: '000', puntoEmision: '001' });

// 3. La autorización (CAI). Esta es FICTICIA y de prueba: cada documento sale con la leyenda
//    «${LEYENDA_PRUEBA}». En producción, registra una vez la de tu resolución del SAR.
await facturador.registrarAutorizacion(autorizacionDemo());

// 4. Una venta. Los montos van como texto, con punto decimal.
const factura = await facturador.emitir({
  preciosIncluyenISV: true,
  lineas: [{ descripcion: 'Café molido 1 lb', cantidad: '2', precioUnitario: '115.00' }],
});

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
  const archivos = plantillas.map(([nombre, contenido]) => {
    const ruta = join(dir, nombre);
    return { nombre, contenido, ruta, anterior: estadoArchivo(ruta) };
  });
  const existentes = archivos.filter((a) => a.anterior !== undefined);
  if (existentes.length && !forzar) {
    console.error(`Ya ${existentes.length > 1 ? 'existen' : 'existe'} ${existentes.map((a) => a.nombre).join(' y ')} en ${dir}: no se tocó nada. Para reemplazarlos, usa: npx factura-hn init --forzar`);
    return 1;
  }
  const irregular = existentes.find((a) => !a.anterior?.isFile());
  if (irregular) {
    console.error(`No se reemplaza ${irregular.nombre}: no es un archivo regular. No se tocó nada.`);
    return 1;
  }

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
  console.log(`Se crearon emitir.mjs y emisor.json en ${dir}.

Siguientes pasos:
  1. node emitir.mjs     emite una factura de prueba: imprime el ticket en la consola, con su número y
                         total, y escribe factura.html con la leyenda «${LEYENDA_PRUEBA}».
  2. Cambia emisor.json por los datos de tu negocio. Para emitir de verdad, registra el CAI de tu
     resolución del SAR y usa un almacén que guarde. Guía: ${GUIA}

emitir.mjs es un módulo ESM (import y await de nivel superior). Necesita factura-hn instalado en este
proyecto: si node dice que no lo encuentra, corre antes npm install factura-hn.`);
  return 0;
}

const COMANDOS = new Set(['demo', 'init', 'iniciar', 'ayuda', '--help', '-h', 'help', 'version', '--version', '-v']);

export async function principal(args: string[], dir = process.cwd()): Promise<number> {
  const [comando = 'ayuda', ...resto] = args;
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
    if (esErrorValidacion(e)) console.error(e.message);
    else console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
