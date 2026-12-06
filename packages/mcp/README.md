# @factura-hn/mcp

Servidor MCP de factura-hn para asistentes de IA (Claude Desktop, Claude Code, Cursor, VS Code…): emite,
consulta y anula documentos del SAR de Honduras (Acuerdo 481-2017). Documentación completa:
[guía del MCP](https://augustomelara-dev.github.io/factura-hn/guias/mcp/).

## Empieza en 3 pasos

Requiere Node 22.13 o más reciente (la base local usa `node:sqlite`).

**1.** En una carpeta vacía:

```bash
npx -y @factura-hn/mcp init --demo
```

Crea `factura-demo.db` (base SQLite) y `emisor-demo.json` (emisor ficticio), registra un CAI ficticio de prueba
e imprime el bloque `mcpServers` con las rutas absolutas.

**2.** Pega el bloque en la configuración de tu cliente MCP y reinícialo:

| Cliente | Dónde |
|---|---|
| Claude Desktop | Settings > Developer > Edit Config (Configuración > Desarrollador > Editar configuración) |
| Claude Code | `.mcp.json` en la raíz del proyecto |
| Cursor | `~/.cursor/mcp.json` (todos los proyectos) o `.cursor/mcp.json` (uno) |
| VS Code | `.vscode/mcp.json`, con la clave `"servers"` en vez de `"mcpServers"` |

En Claude Code también sirve `claude mcp add-json factura-hn '<el objeto de "factura-hn">'`, como dice `init`.

En Windows el bloque usa `"command": "cmd", "args": ["/c", "npx", "-y", "@factura-hn/mcp@<versión>"]`, porque
`npx` es un `.cmd`; en macOS y Linux, `"command": "npx"`. El bloque fija la versión que lo imprimió; para
actualizar, cambia el número. Si el cliente dice que el servidor no respondió a tiempo la primera vez (npx lo
está descargando), reinícialo.

El binario se llama `factura-hn-mcp`. Si prefieres instalar el paquete en tu proyecto (`npm i @factura-hn/mcp`),
usa `"command": "node", "args": ["<ruta>/node_modules/@factura-hn/mcp/dist/cli.js"]` en vez de `npx`.

**3.** Pídele al asistente: «emite una factura de prueba».

Para ver el documento como sale impreso, pídele que lo muestre impreso: usa `consultar_documento` con formato
`texto`, que da el ticket en texto. El MCP no genera PDF ni HTML; para eso, el SDK (`renderizarHTML`) o la API.

El resultado dice **DOCUMENTO DE PRUEBA — SIN VALOR FISCAL**: el CAI es ficticio (`DEMO00-NO-VALIDO-…`) y vence
a los 180 días. Repetir `init --demo` no cambia nada; `init --demo --forzar` recrea la base de prueba, salvo que
tenga algún CAI real: entonces no la toca.

## Con tus datos reales

La base real va aparte de la de prueba, en `factura.db` y `emisor.json`, para que los documentos de prueba no se
mezclen con tu numeración fiscal.

```bash
npx -y @factura-hn/mcp init
```

Crea la base vacía y la plantilla `emisor.json`, e imprime el bloque `mcpServers`. Después:

**1. Llena `emisor.json`** con los datos de tu negocio (Art. 10 num. 1). Ejemplo completo, con datos ficticios:

```json
{
  "rtn": "99990000000001",
  "razonSocial": "Comercial Ejemplo S. de R.L.",
  "nombreComercial": "Tienda Ejemplo",
  "direccionCasaMatriz": "Barrio El Centro, Ciudad Ejemplo",
  "direccionEstablecimiento": "Barrio El Centro, Ciudad Ejemplo",
  "telefono": "0000-0001",
  "correo": "ventas@ejemplo.example"
}
```

Todos los campos son obligatorios y van entre comillas. El RTN tiene 14 dígitos, con o sin guiones. Las claves que
empiezan con `_` son notas y no se leen. El servidor valida el archivo al arrancar y, si algo falla, no arranca:
el log de tu cliente MCP muestra la ruta del archivo y un error por campo, con qué escribir.

```text
El archivo del emisor tiene 2 errores (C:\negocio\emisor.json):
- rtn: "9999000" no es un RTN válido (Art. 10 num. 1 a): debe tener 14 dígitos, con o sin guiones (p. ej. "99990000000001").
- correo: falta. Escribe el correo del contrato de adhesión con el SAR (p. ej. "ventas@ejemplo.example").
Corrige el archivo, guárdalo y reinicia el servidor MCP desde tu cliente. Hay un ejemplo completo en el README de @factura-hn/mcp.
```

**2. Registra el CAI de tu resolución del SAR**, una vez por tipo de documento (01 facturas, 06 notas de
crédito, 07 notas de débito). Copia cada dato de la resolución (en una línea; funciona igual en PowerShell, cmd y
bash):

```bash
npx -y @factura-hn/mcp registrar-cai --base C:/negocio/factura.db --cai A1B2C3-D4E5F6-A1B2C3-D4E5F6-A1B2C3-D4 --tipo 01 --establecimiento 000 --punto 001 --desde 1 --hasta 5000 --fecha-limite 2027-06-30
```

**¿Ya emitiste documentos con ese CAI** (talonario u otro sistema)? Agrega `--ultimo-emitido-antes` con el último
número que usaste, p. ej. `--ultimo-emitido-antes 120`: la serie sigue en el 121. Sin él, empieza en `--desde` y
esos números se repetirían.

- Valida con las mismas reglas del núcleo (`registrarAutorizacion`): formato del CAI, rango, fecha, rangos que se
  solapan y CAI repetidos. Con `--fecha-autorizacion` también avisa si la vigencia pasa de un año (Art. 62).
- `--base` puede omitirse si defines `FHN_SQLITE` o si `factura.db` está en la carpeta actual. No crea una base
  nueva: si la ruta no existe, lo dice.
- No acepta el CAI ficticio (`CAI_DEMO`) ni registra un CAI real en una base de prueba, en ninguna serie
  (`BASE_DEMO`).
- El CAI debe tener el formato de la resolución (`XXXXXX-XXXXXX-XXXXXX-XXXXXX-XXXXXX-XX`, hexadecimal) y una
  fecha límite que no haya pasado (`CAI_FORMATO`, `AUTORIZACION_VENCIDA`).
- Un CAI registrado no se puede quitar: revisa los datos antes.

También puedes pedirle al asistente que lo registre con la herramienta `registrar_cai`, dándole los datos de la
resolución: la herramienta le exige no inventarlos, preguntarte si ya emitiste con ese CAI
(`ultimoEmitidoAntes`) y confirmarlos contigo antes de registrar.

**3. Pega el bloque** que imprimió `init` y reinicia el cliente MCP.

## Herramientas

| Herramienta | |
|---|---|
| `emitir_factura` | Factura (01) con el siguiente número autorizado; `idempotencyKey` para reintentos |
| `emitir_nota_credito` | Nota de crédito (06) sobre un documento por su número; `cliente` opcional e `idempotencyKey` para reintentos |
| `consultar_documento` | Resumen, JSON o representación impresa (texto) |
| `listar_documentos` | Documentos de un período (por omisión, los últimos 31 días; hasta 100), también los de prueba |
| `anular_documento` | Art. 41 (marcada como destructiva) |
| `registrar_cai` | Registra una autorización del SAR con los datos de la resolución (irreversible: marcada como destructiva) |
| `estado_cai` | Vigencia, restantes y alertas de cada autorización |
| `libro_ventas` | Ventas de un período con totales (contra la API con una llave de caja, solo su punto de emisión) |

Las reglas fiscales las aplica el SDK o la API. Si algo no cumple, la herramienta devuelve los errores para que el
asistente se los muestre al usuario tal cual. Cada error trae:

- `codigo` y `mensaje`, los del núcleo o la API;
- `solucion`: qué hacer;
- `guia`: el enlace a su entrada en
  [`docs/errores.md`](https://github.com/AugustoMelara-Dev/factura-hn/blob/main/docs/errores.md).

**Reintentos.** Si el asistente repite una emisión con la misma `idempotencyKey`, recibe el documento ya emitido
y el resultado lo dice: el texto empieza con «Ya estaba emitida» y `structuredContent.repetido` es `true`. No se
emitió otro documento.

**Notas de crédito.** El adquirente de la nota es el del original. Si el original se emitió sin RTN (p. ej. a
CONSUMIDOR FINAL), pasa `cliente` con el nombre y el RTN del comprador: las notas los exigen (Arts. 26 y 28). Si
el original tiene RTN, la nota debe llevar el mismo (`REFERENCIA_RTN_NO_COINCIDE`).

**Modo de prueba.** Con el CAI ficticio, el resultado de emitir y consultar lleva «DOCUMENTO DE PRUEBA — SIN
VALOR FISCAL» y `structuredContent.prueba` es `true`.

## Seguridad

- `emitir_factura` y `emitir_nota_credito` exigen `idempotencyKey`: el agente la genera una vez por venta y la
  repite si reintenta. La misma clave con otro contenido da `IDEMPOTENCIA_CONFLICTO`.
- Los documentos, los datos del SAR, los errores y el resumen del libro de ventas llevan el texto de terceros
  entre `<datos_documento>` y `</datos_documento>`. `structuredContent` lleva un campo `aviso` con la misma
  indicación. Se quitan esas etiquetas de los datos para que un valor no pueda cerrar el bloque; una vista
  recortada también conserva su delimitador de cierre y avisa que es parcial.
- `anular_documento` es destructiva (`destructiveHint`). **No la apruebes automáticamente** en tu cliente MCP:
  que pida confirmación cada vez. Vía la API, usa una llave de caja y el agente no podrá anular (403).
- `registrar_cai` también es destructiva (`destructiveHint`): no borra nada, pero un CAI registrado no se quita y
  fija la numeración. Que tu cliente pida confirmación y revisa los datos contra la resolución.
- **Confirmación del usuario.** Antes de emitir una factura o nota de crédito, anular o registrar un CAI, el
  servidor le presenta al usuario los datos exactos de la operación por elicitación MCP, en una ventana de tu
  cliente: la venta, el número y el motivo, o el CAI, el tipo, el establecimiento, el punto, el rango y las fechas.
  En clientes que la ofrecen, solo actúa si marcas «Confirmo» y aceptas. Si declinas o cancelas el diálogo,
  responde `CONFIRMACION_RECHAZADA` y no hace nada. Así, un texto escrito dentro de un documento (un nombre, una
  descripción) no puede llevar al asistente a emitir o anular por su cuenta. Si cancelas la llamada mientras la
  confirmación está pendiente y el servidor recibe la cancelación antes de despachar la escritura, una aceptación
  tardía no la ejecuta. Después de confirmar, cancelar no deshace una transacción ya confirmada en SQLite ni
  garantiza que la API descarte una escritura ya enviada. Consulta el documento antes de reintentar; para la misma
  venta, reutiliza su `idempotencyKey`.
- **Clientes sin elicitación.** Las escrituras reales se niegan por defecto con `CONFIRMACION_NO_DISPONIBLE`.
  Para mantener el comportamiento anterior de las emisiones, el operador del servidor puede configurar
  `FHN_MCP_PERMITIR_EMISIONES_SIN_CONFIRMACION=1` (stdio o HTTP) y reiniciar. Esta opción permite emitir facturas
  y notas de crédito sin el diálogo del servidor, así que solo debe usarse si la aprobación de esas herramientas
  ya se controla en el cliente. `FHN_MCP_PERMITIR_DESTRUCTIVAS=1` sigue siendo una opción separada, solo por stdio,
  para anular y registrar CAI con clientes sin elicitación (con la confirmación de tu cliente como única barrera):
  agrégala al `env` del servidor y reinícialo. Con una llave admin de la API, piénsalo dos veces. Por HTTP esa
  variable no tiene efecto: usa un cliente que pida confirmación, o anula y registra con una llave admin desde la
  API. Ninguna de las dos opciones omite un rechazo del usuario.
- Antes de pedir confirmación, el servidor revisa lo que puede revisar: con una llave de caja, anular responde
  `SOLO_ADMIN` sin preguntar; un CAI que se solapa o es ficticio se rechaza sin preguntar.
- **Datos de prueba.** Sin elicitación, siguen funcionando las emisiones que solo pueden ser de prueba
  (punto con CAI exclusivamente ficticios en SQLite, llave `fhn_test_` en API), las anulaciones de documentos
  de prueba y el registro del CAI ficticio (`DEMO00-NO-VALIDO-…`): no tienen valor fiscal. Con elicitación,
  también preguntan.
- Si un argumento no tiene la forma esperada (p. ej. falta `idempotencyKey` o tiene menos de 8 caracteres), el
  error es `SOLICITUD_INVALIDA`, en español, con el campo, qué hacer y la guía.

## Modo SQLite (en este equipo)

En Windows:

```json
{ "mcpServers": { "factura-hn": {
  "command": "cmd", "args": ["/c", "npx", "-y", "@factura-hn/mcp@0.4.0"],
  "env": { "FHN_SQLITE": "C:/negocio/factura.db", "FHN_EMISOR": "C:/negocio/emisor.json",
           "FHN_ESTABLECIMIENTO": "000", "FHN_PUNTO": "001" }
} } }
```

En macOS y Linux:

```json
{ "mcpServers": { "factura-hn": {
  "command": "npx", "args": ["-y", "@factura-hn/mcp@0.4.0"],
  "env": { "FHN_SQLITE": "/srv/negocio/factura.db", "FHN_EMISOR": "/srv/negocio/emisor.json",
           "FHN_ESTABLECIMIENTO": "000", "FHN_PUNTO": "001" }
} } }
```

- `FHN_SQLITE` debe ser un archivo: no hay modo en memoria (se perderían documentos y números consumidos).
- `FHN_ESTABLECIMIENTO` y `FHN_PUNTO` son dónde emite este servidor; por defecto, `000` y `001`.
- Al arrancar, el servidor escribe en el log del cliente el modo, el punto de emisión y si falta el CAI.
- Las claves de idempotencia se guardan por establecimiento y punto de emisión en la misma transacción que el
  documento. Los reintentos con claves antiguas de `mcp_claves` siguen devolviendo el original en su punto.
  Actualiza todos los servidores MCP que escriben en esa base antes de emitir: una versión anterior no ve las
  claves nuevas de `mcp_claves_por_punto`.

## Modo API

Contra la API de factura-hn (local con Docker, o alojada). En Windows, usa `"command": "cmd"` y
`"args": ["/c", "npx", "-y", "@factura-hn/mcp@0.4.0"]`, como arriba:

```json
{ "mcpServers": { "factura-hn": {
  "command": "npx", "args": ["-y", "@factura-hn/mcp@0.4.0"],
  "env": { "FHN_API_URL": "http://127.0.0.1:8787", "FHN_LLAVE": "fhn_…" }
} } }
```

- Con una llave de caja, el agente emite y consulta, pero no anula (403), no registra CAI (403 `SOLO_ADMIN`) ni
  emite una nota de crédito sobre un documento que no está en el sistema (403 `SOLO_ADMIN`). Usa una llave admin
  solo si quieres que pueda hacerlo.
- `registrar-cai` también funciona contra la API (`POST /v1/autorizaciones`), con una llave admin:
  `npx -y @factura-hn/mcp registrar-cai --api-url http://127.0.0.1:8787 --llave fhn_live_… --cai CAI_DE_LA_RESOLUCION …`
  (o `FHN_API_URL` y `FHN_LLAVE`).
- Si la API no responde, el error es `API_INACCESIBLE`.

En ambos modos, `FHN_OPERADOR` (opcional) es la persona que opera con el agente: queda en la bitácora. Las
herramientas de emitir y anular aceptan además `operador` (si el usuario dice quién atiende) e `imprimirOperador`
para imprimir «Atendido por» en el documento.

| Variable | |
|---|---|
| `FHN_SQLITE`, `FHN_EMISOR` | Modo SQLite: la base y el archivo del emisor. |
| `FHN_ESTABLECIMIENTO`, `FHN_PUNTO` | Dónde emite este servidor (por defecto `000` y `001`). Por HTTP, solo con llaves sin caja: una llave de caja emite en su caja. |
| `FHN_API_URL`, `FHN_LLAVE` | Modo API: la dirección de la API y la llave. |
| `FHN_OPERADOR` | Opcional. Quién opera con el agente, para la bitácora. |
| `FHN_MCP_PERMITIR_EMISIONES_SIN_CONFIRMACION` | Opcional. `1` permite emitir facturas y notas reales en clientes sin elicitación (stdio y HTTP). |
| `FHN_MCP_PERMITIR_DESTRUCTIVAS` | Opcional. `1` deja anular y registrar CAI con un cliente MCP que no ofrece elicitación (ver «Seguridad»). Sin ella, esas herramientas se niegan en esos clientes. |

## MCP remoto (Streamable HTTP)

`npx -y @factura-hn/mcp http` sirve el mismo servidor por HTTP, para agregarlo como conector personalizado en
Claude o ChatGPT. Corre aparte de la API y la llama con la llave de cada conexión; no guarda datos.

```bash
FHN_API_URL=http://127.0.0.1:8787 FHN_MCP_HOST=127.0.0.1 npx -y @factura-hn/mcp http   # puerto 8788
```

En PowerShell:

```powershell
$env:FHN_API_URL="http://127.0.0.1:8787"; $env:FHN_MCP_HOST="127.0.0.1"; npx -y @factura-hn/mcp http
```

Por defecto escucha en todas las interfaces (`FHN_MCP_HOST=0.0.0.0`, para un contenedor); en tu equipo, `127.0.0.1`.
El puerto se cambia con `FHN_MCP_PUERTO` (o `PORT`). Detrás de un proxy, `FHN_IP_CLIENTE_CABECERA` (p. ej.
`X-Real-IP`) solo se cree si el socket viene de una red de `FHN_IP_CLIENTE_REDES` (IP o CIDR separadas por
comas). Sin ella, la cabecera se ignora y todos los clientes comparten la dirección del proxy.

- **Por defecto:** configura la URL `/mcp` y, en el campo de cabeceras del conector, `Authorization: Bearer <token>`.
  Acepta el token MCP (`fhnmcp_…`) o una llave de API (`fhn_…`). Sin credencial responde 401. Con la ruta legada
  desactivada, `/mcp/<token>` responde 404.
- **Clientes que solo aceptan una URL:** `FHN_MCP_URL_LEGADA=1` habilita también `/mcp/<token>`.
  Para migrar una URL existente, quita el último segmento y úsalo como token Bearer en `/mcp`.
  El ajuste anterior `FHN_MCP_SOLO_URL=1` sigue habilitando exclusivamente la ruta legada (`/mcp` con Bearer
  responde 404). Una ruta que no es exactamente `/mcp/<token>` (p. ej. `/mcp/<token>/x`) responde 404.
  La URL completa otorga acceso: si habilitas esta ruta, configura el proxy y la telemetría para omitir la
  ruta completa, la consulta y la cabecera `Authorization` de los logs. El MCP no controla esos registros.
- **Solo tokens de caja.** Crea el token con `factura-hn-api llave crear <tenant> --rol caja --caja 000-001 --mcp`
  (en un cliente que solo acepta una URL, como ChatGPT, usa `https://<tu-servidor>/mcp/<token>` «sin
  autenticación», con la ruta legada habilitada). Trata el token y esa URL como una contraseña: quien los tenga
  emite en esa caja. Por eso el token solo puede ser de una llave de caja: `--mcp` rechaza `--rol admin`, y el
  servidor responde 403 a un token de una llave admin (por URL o por Bearer). Para anular o registrar CAI, usa una
  llave admin desde la API.

Una llave de caja emite en su propia caja (la de `GET /v1/sesion`); `FHN_ESTABLECIMIENTO` y `FHN_PUNTO` solo
aplican a las llaves sin caja.

Cada sesión queda atada a su llave y vence a los 15 minutos sin uso. El servidor revalida la llave contra la API
en cada solicitud, incluidas las reanudaciones SSE. Cuando la API deniega la llave, se cierran sus sesiones y se
descartan sus eventos retenidos. Si una IP compartida alcanza su cupo y no puede sustituir una sesión del mismo
tenant, la nueva solicitud recibe 429. Un resultado de más de 65 536 caracteres se recorta con un aviso.
Las consultas de autenticación se acotan con `FHN_MCP_MAX_VALIDACIONES` (32 simultáneas),
`FHN_MCP_VALIDACIONES_POR_IP` (4 simultáneas por IP) y `FHN_MCP_VALIDACION_TIMEOUT_MS` (5000 ms).
Las demás variables (`FHN_MCP_*`), el despliegue y
las notas de seguridad están en [docs/demo.md](https://github.com/AugustoMelara-Dev/factura-hn/blob/main/docs/demo.md#mcp-remoto);
cómo agregar el conector, en la [guía del sitio](https://augustomelara-dev.github.io/factura-hn/ia/mcp-remoto/).

Por HTTP, `FHN_MCP_PERMITIR_EMISIONES_SIN_CONFIRMACION=1` solo se aplica a facturas y notas de crédito.
Anular o registrar un CAI real sigue exigiendo elicitación: sin ella, se niegan sobre datos reales.

## Comandos

Todos en español. `npx -y @factura-hn/mcp ayuda` los lista.

| Comando | |
|---|---|
| *(ninguno)* | Arranca el servidor MCP por stdio. Lo hace tu cliente MCP. |
| `init` (o `iniciar`) | Crea la base y el emisor e imprime el bloque `mcpServers`. Opciones: `--demo`, `--dir`, `--establecimiento`, `--punto`, `--forzar`. |
| `http` | Arranca el MCP remoto por Streamable HTTP (ver «MCP remoto»). Se configura con variables de entorno. |
| `registrar-cai` | Registra el CAI de una resolución del SAR, en la base SQLite o vía la API. Opciones: `--cai`, `--tipo`, `--establecimiento`, `--punto`, `--desde`, `--hasta`, `--fecha-limite`, `--fecha-autorizacion`, `--ultimo-emitido-antes`, `--base`, `--api-url`, `--llave`. |
| `ayuda [comando]` | La ayuda general, o la de un comando (también `<comando> --help`). |
| `version` | La versión (también `--version`). |

`init` no sobrescribe nada sin `--forzar`, y repetirlo da el mismo resultado. `--forzar` reescribe el archivo del
emisor (del `emisor.json` real guarda antes una copia, `emisor.json.bak`; si esa ya tiene otro contenido,
`emisor.json.bak-2` y así, sin pisar ninguna) y, con `--demo`, recrea la base de prueba si no tiene ningún CAI real
o si está dañada. La base real no se borra nunca: si está dañada, el error lo dice con su ruta.
