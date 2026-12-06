# Propiedades con el código real (fast-check)

Estas pruebas generan secuencias de operaciones al azar y las ejecutan contra el código real de los paquetes (núcleo,
almacenes en memoria, SQLite y Postgres, API y MCP en proceso). Cada propiedad compara el resultado con un modelo
simple o con otra implementación. Complementan la verificación de `verificacion/z3` (aritmética, para todo valor) y
`verificacion/tla` (concurrencia, todos los estados de un modelo pequeño).

Cada campaña corre con `FHN_PROP_CORRIDAS=100000` y una semilla fija. `FHN_PROP_INFORME` anota una línea JSON por
`fc.assert` con los casos corridos, los saltados, la semilla y el resultado. Esas líneas están en
[`resultados/`](resultados/). En el CI cada archivo corre con 200 casos (unos segundos) y las propiedades de Postgres
se omiten sin `FHN_PG_URL`.

Las propiedades caras usan una fracción de `FHN_PROP_CORRIDAS` (`corridas(f)`). Para llegar a 100 000 casos se
corren varias veces con semillas distintas: los casos de cada corrida están en su línea del informe.

## Resultados

| # | Invariante | Archivo | Casos | Semilla(s) | Resultado |
|---|---|---|---|---|---|
| 1 | Correlativos, rango y fecha límite, saldo de notas, anulados, totales (Art. 9) y letras, sobre documentos reales | `core/test/propiedades/documentos.prop.test.ts` (memoria) | 100 000 | 20261203 | 0 fallos |
| 2 | Memoria ≡ SQLite, byte a byte, más los invariantes de la fila 1 | `postgres/test/propiedades/equivalencia.prop.test.ts` | 100 000 | 20261204 | 0 fallos |
| 3 | Memoria ≡ SQLite ≡ Postgres con RLS, dos tenants por secuencia y reinicio con otro pool | `postgres/test/propiedades/equivalencia.prop.test.ts` | 107 000 (22 corridas) | 20261301…20261514 | 0 fallos |
| 4 | Correlativos con varias cajas a la vez y reinicios: SQLite (un archivo, varias conexiones) | `postgres/test/propiedades/correlativos.prop.test.ts` | 100 000 | 20261205 | 0 fallos |
| 5 | Correlativos con varias cajas a la vez y reinicios: Postgres (varios pools, otras conexiones al reiniciar) | `postgres/test/propiedades/correlativos.prop.test.ts` | 105 000 (21 corridas) | 20261301…20261614 | 0 fallos |
| 6 | Idempotencia de `POST /v1/documentos`: misma respuesta byte a byte, una sola emisión, 422 con otro cuerpo | `api/test/propiedades/idempotencia.prop.test.ts` | 100 000 (20 corridas) | 20261210…20261229 | 0 fallos tras la corrección (ver abajo) |
| 7 | Aislamiento entre tenants en la API: datos, caché de PDF, reportes, llaves y webhooks | `api/test/propiedades/aislamiento.prop.test.ts` | 109 000 (25 corridas) | 20261301…20261715 | 0 fallos |
| 8 | Aislamiento entre tenants en el MCP remoto: respuestas, sesiones y efectos | `mcp/test/propiedades/aislamiento.prop.test.ts` | 110 400 (25 corridas) | 20261301…20261844 | 0 fallos |

Cada línea de `resultados/<archivo>.jsonl` es una corrida: casos, saltados (0 en todas), semilla y resultado. Ninguna
corrida falló.

La fila 6 encontró un defecto: la respuesta repetida guardaba una copia en jsonb, que reordena las claves, así que el
cuerpo no era idéntico byte a byte a la primera respuesta (los mismos datos, otro orden). Quedó corregido en
`fix(api): la respuesta repetida por idempotencia es idéntica byte a byte a la original`; los 100 000 casos son
posteriores a la corrección.

Las filas 3, 5, 7 y 8 se corrieron en varios procesos a la vez con
[`correr-campanas.mjs`](correr-campanas.mjs): cada proceso usa su semilla y su propia base. Los casos y sus
garantías son los mismos que con un solo proceso.

## Qué comprueba cada propiedad

**Motor común** (`packages/core/test/propiedades/secuencias.ts`). Genera secuencias de hasta 20 comandos sobre dos
tenants que usan el mismo emisor y los mismos CAI:

- registrar autorizaciones con rangos, fechas límite y tipos al azar;
- emitir facturas y notas de crédito y débito, con varias líneas, tasas, descuentos, exoneraciones, dólares y precios
  con ISV incluido;
- notas sobre un documento propio, uno de otro tenant o uno inventado, con líneas copiadas, parciales o libres, y con
  el cliente original, el mismo u otro;
- anular, buscar, listar, leer la bitácora y corregir;
- adelantar el reloj inyectado;
- cerrar y reabrir el almacén.

`verificarInvariantes` lleva un modelo propio y comprueba lo siguiente después de cada comando:

- **Numeración.** El número es el que toca: el menor libre de las autorizaciones vigentes, sin huecos ni repetidos,
  dentro del rango. El CAI, la fecha y la fecha límite son los de esa autorización. `RANGO_AGOTADO`,
  `AUTORIZACION_VENCIDA` y `SIN_AUTORIZACION` salen solo cuando no queda ningún número válido.
- **Notas.** Toda nota va en lempiras y con RTN. La suma de las notas de crédito sobre un documento (total, gravado e
  ISV por tasa) nunca pasa del original. Si el original está en dólares, se compara convertido con su tipo de cambio.
- **Anulados.** Un anulado nunca cambia, byte a byte. Anular cambia solo `estado` y `anulacion`. Anular otra vez da
  `YA_ANULADO`.
- **Aislamiento.** Buscar y listar solo devuelven documentos del tenant. Al final, el almacén coincide con el modelo.
- **Totales** (`verificarTotales`):
  - total = gravado 15 % + gravado 18 % + exento + exonerado + ISV;
  - el ISV de cada tasa está a medio centavo o menos del exacto (Art. 9);
  - con precios que incluyen el ISV, el total no pasa de la suma de los precios (ajuste de 0 a 2 centavos);
  - sin ISV incluido, la suma de los grupos es la de los importes;
  - un documento exonerado no lleva ISV ni gravado.
- **Letras** (`verificarLetras`). El monto en letras, leído con el analizador independiente de
  `verificacion/z3/analizador-letras.mjs`, es exactamente `totales.total`, en lempiras y en dólares. El HTML impreso
  lo contiene.

**Equivalencia.** La misma secuencia se ejecuta, con el mismo reloj fijo, en memoria, en SQLite (`:memory:`) y en
Postgres con RLS (dos tenants, rol sin privilegios). En Postgres, `reiniciar` cambia de pool. Se compara byte a byte la
bitácora de cada comando (JSON del documento o código de error, listados, tipos de evento) y el estado final. Después
corren todos los invariantes anteriores en cada almacén.

**Correlativos con concurrencia y reinicios.** Cada caso genera de 1 a 4 autorizaciones por punto (rangos disjuntos
con huecos, de 1 a 5 números, fechas límite que vencen durante el caso) y dos fases. Cada fase usa de 2 a 4 cajas con
`Promise.all`, con una conexión o un pool propio por caja. Entre fases se cierra y se reabre todo, y el reloj avanza.
Los números emitidos en cada fase son exactamente los primeros disponibles, sin huecos ni repetidos. Los errores son
solo de rango agotado o vencido. El almacén final coincide con lo devuelto, con un evento por documento.

SQLite usa un archivo en WAL con `synchronous = NORMAL`: no se simulan caídas del sistema, y con `FULL` cada commit
espera un fsync que en Windows hace la campaña inviable.

**Idempotencia de la API.** Para `POST /v1/documentos`, cada caso genera:

- una clave con cualquier carácter visible;
- dos ventas;
- una llave admin o de caja;
- un lote simultáneo que mezcla los dos cuerpos;
- repeticiones después del lote.

Todas las respuestas 201 deben ser idénticas byte a byte. El otro cuerpo debe recibir 422 `IDEMPOTENCIA_CONFLICTO`.
Nunca debe haber un 500. Debe haber exactamente una respuesta no repetida y un documento nuevo en el tenant.

**Aislamiento en la API.** Tres tenants comparten a propósito los CAI, los puntos, los números y las claves de
idempotencia, y tienen llaves admin y de caja. Las operaciones son:

- emitir;
- leer en JSON y en PDF (el PDF de prueba lleva el documento, para ver de quién es, incluida la caché);
- anular;
- listar;
- leer la bitácora;
- pedir el libro de ventas;
- listar las llaves.

Ninguna respuesta trae datos de otro tenant, y una caja solo ve su punto. Después de cada caso se despachan los
webhooks. Cada entrega se firma con el secreto de un solo tenant y lleva solo sus documentos. Las entregas de cada
tenant son exactamente sus emisiones y anulaciones del caso.

**Aislamiento en el MCP.** Los mismos tres tenants comparten CAI y números, cada uno con su token del MCP (una llave
`solo_mcp`). Las operaciones son:

- emitir, emitir notas, consultar, anular, pedir el estado del CAI y el libro de ventas;
- usar la sesión de otro tenant con el token propio en la URL o con la llave por Bearer.

Las comprobaciones son:

- ninguna respuesta lleva el nombre, el RTN ni el token de otro tenant;
- un número que solo existe en otro tenant es `NO_ENCONTRADO`;
- anular y emitir notas no cambian el estado ni los correlativos de los demás tenants;
- usar la sesión de otro tenant es 404.

## Cómo reproducir

Las propiedades de memoria y SQLite no necesitan nada más. Las de Postgres, la API y el MCP necesitan una base vacía
para pruebas:

```sh
export FHN_PG_URL=postgres://postgres@127.0.0.1:54329/factura_hn_props
```

Cada fila de la tabla se reproduce así, desde la raíz del repositorio:

```sh
FHN_PROP_CORRIDAS=100000 FHN_PROP_SEMILLA=<semilla> FHN_PROP_INFORME=$PWD/verificacion/propiedades/resultados/<archivo>.jsonl \
  pnpm --filter <paquete> exec vitest run <archivo de la propiedad>
```

Por ejemplo:

```sh
FHN_PROP_CORRIDAS=100000 FHN_PROP_SEMILLA=20261203 pnpm --filter factura-hn exec vitest run test/propiedades/documentos.prop.test.ts
```

## Qué no cubre

- **Caídas del sistema.** Ninguna propiedad apaga la máquina ni el servidor de Postgres a mitad de un commit: los
  reinicios cierran y reabren conexiones. La durabilidad del commit depende de `fsync`, con los valores por omisión que los adaptadores no
  cambian (Postgres con `synchronous_commit = on`, SQLite con `synchronous = FULL`). Las campañas de SQLite sobre
  archivo usan `synchronous = NORMAL` para poder correr; eso no cambia el resultado de ninguna comparación, porque no
  hay caídas.
- **Concurrencia exhaustiva.** Las propiedades prueban muchas intercalaciones al azar, no todas. Todas las de un
  modelo pequeño las cubre TLC en `verificacion/tla`.
- **Aritmética para todo valor.** Las propiedades prueban valores al azar; z3 prueba las cotas del redondeo del Art. 9
  para todo valor en `verificacion/z3`.
- **Redondeo en dólares.** Se verifica la regla que el código aplica hoy a los documentos en dólares. Si esa regla es la
  que pide el SAR está pendiente de confirmar con un contador; no se cambió.
