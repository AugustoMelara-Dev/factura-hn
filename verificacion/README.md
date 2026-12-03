# Verificación formal de factura-hn

Esta carpeta demuestra (o refuta) invariantes que el código da por supuestos, con dos técnicas:

- **z3** (paquete npm `z3-solver`, SMT sobre enteros): la aritmética del ISV y de los totales
  (`packages/core/src/dinero.ts` y `calculo.ts`). Para cada propiedad se le pide a z3 un contraejemplo de su negación:
  `unsat` = demostrada para **todo** valor dentro del rango declarado; `sat` = contraejemplo concreto, que el script
  vuelve a ejecutar con el código real.
- **TLA+ / TLC** (verificación de modelos): la concurrencia de la emisión, la idempotencia de la API, las notas de
  crédito con anulaciones y la cuota mensual, con varias cajas o réplicas, transacciones al grano real (BEGIN,
  `FOR UPDATE`, lecturas, escrituras, COMMIT/ROLLBACK) y caídas en cualquier punto. TLC recorre **todos** los estados
  alcanzables de un modelo con constantes pequeñas.

Además, la conversión a letras (`letras.ts`) se verifica de forma exhaustiva con un analizador independiente.

Nada de esto modifica `packages/`: los scripts importan el núcleo compilado (`packages/core/dist`).

## Cómo reproducir

Requisitos: Node 20 o posterior, pnpm, y Java 11 o posterior para TLC.

```sh
pnpm install --frozen-lockfile
# TLC (no se versiona; queda en verificacion/herramientas/, que está en .gitignore):
mkdir -p verificacion/herramientas
curl -L -o verificacion/herramientas/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar

# Todo (compila el núcleo, corre z3, letras, TLC y los contraejemplos abiertos):
pnpm verificar:formal                 # = node verificacion/correr-todo.mjs
node verificacion/correr-todo.mjs --sin-tlc     # sin Java
node verificacion/correr-todo.mjs --estricto    # un contraejemplo abierto también hace fallar la corrida
```

`correr-todo.mjs` sale con código ≠ 0 si una propiedad que debía demostrarse no se demuestra, si un mutante no da
contraejemplo o si una corrida de TLC no da lo esperado. Los contraejemplos abiertos (pruebas en `contraejemplos/` que
fallan a propósito mientras el código no cambie) se muestran aparte; con `--estricto` también cuentan como falla.

Por partes:

```sh
pnpm --filter factura-hn build                    # los scripts usan packages/core/dist
node verificacion/z3/dividir.mjs                  # propiedad 3
node verificacion/z3/calculo.mjs                  # propiedades 1 y 2
node verificacion/z3/letras.mjs                   # propiedad 4
node verificacion/tla/correr-tlc.mjs              # los 4 modelos y sus variantes
node verificacion/tla/correr-tlc.mjs Idempotencia # solo las corridas cuyo .cfg empieza así
node --test verificacion/contraejemplos/*.test.mjs
```

Una corrida suelta de TLC, como la hace `correr-tlc.mjs` (desde `verificacion/tla/`):

```sh
cd verificacion/tla
java -XX:+UseParallelGC -cp ../herramientas/tla2tools.jar tlc2.TLC -workers auto -deadlock -cleanup -noGenerateSpecTE Correlativos.tla -config Correlativos.cfg
```

(`-deadlock` desactiva la detección de bloqueo mutuo: los procesos del modelo terminan al agotar sus intentos, y eso
no es un error. Los modelos solo comprueban seguridad.)

Las salidas quedan en `verificacion/resultados/`: `z3-dividir.txt`, `z3-calculo.txt`, `letras.txt`,
`tlc-resumen.txt` y `tlc/<configuración>.txt` (resumen de TLC y, si la hubo, la traza del contraejemplo).

## Resultados

«Demostrado» con z3 = para todo valor del rango; con TLC = en todo estado alcanzable del modelo con las constantes
indicadas (no para cualquier número de procesos). Cada invariante de TLC tiene además un mutante en el que TLC **sí**
encuentra el contraejemplo (columna «mutante»), para mostrar que el modelo no la cumple por construcción.

| # | Invariante | Técnica | Resultado | Supuestos | Comando |
|---|---|---|---|---|---|
| P1 | `total = gravado15 + gravado18 + gravado0 + exento + exonerado + isv15 + isv18`; con ISV incluido `total + ajustePorRedondeo = Σ precios`; exonerado sin ISV; el tope de `validarLineas` acota el total en los 4 modos | z3 (P1.1-P1.8) | demostrado | importes por grupo ≥ 0 bajo el tope; cantidad y precio ≤ `MAX_SAFE_INTEGER × 10^4` | `node verificacion/z3/calculo.mjs` |
| P2 | ISV = regla del Art. 9 que implementa el código (fracción < 0.005 baja, ≥ 0.005 sube): `100·ISV ≤ base·tasa + 50`; con ISV incluido `base + ISV ≤ precio`, ajuste ∈ {0, 1} por tasa, base máxima, ciclo de a lo sumo 2 vueltas | z3 (P2.0-P2.3) | demostrado | `0 ≤ base, T ≤ 10^15 − 1`; tasas 15 y 18 | `node verificacion/z3/calculo.mjs` |
| P3 | `dividirRedondeando`: entero más cercano, empates lejos de cero, signo, simetría, unicidad | z3 (P3.1-P3.6) | demostrado (también sin cota) | `d ≠ 0` | `node verificacion/z3/dividir.mjs` |
| P4 | `parsear(centavosEnLetras(x)) = x` y gramática del español | exhaustivo + muestras | demostrado para 0…999 999 enteros; 1 270 325 casos sin error | analizador independiente | `node verificacion/z3/letras.mjs` |
| M1 | Correlativos: sin duplicados, sin huecos (salvo números de autorizaciones vencidas, Art. 42), dentro del rango de su autorización, fecha de emisión ≤ fecha límite, orden cronológico, la serie nunca retrocede | TLC, 1 266 734 estados distintos, diámetro 34 | demostrado en el modelo; los 7 mutantes dan contraejemplo | 3 cajas, 2 autorizaciones (4 números), reloj de 3 días, 2 caídas | `node verificacion/tla/correr-tlc.mjs Correlativos` |
| M1′ | Ningún documento se **confirma** después de la fecha límite (instante real, no la fecha impresa) | TLC + prueba con el código real | **contraejemplo** (ver abajo) | el reloj avanza entre `reloj()` y el COMMIT | `node --test verificacion/contraejemplos/*.test.mjs` |
| M2 | Idempotencia: a lo sumo un documento por clave; todas las respuestas 201 con el mismo número; huella distinta → 422; nunca 500 por la carrera | TLC, 7 753 estados distintos, diámetro 24 | demostrado en el modelo; 4 mutantes dan contraejemplo | 3 solicitudes (2 con el mismo cuerpo, 1 distinto en otra serie), 3 caídas, 2 reintentos | `node verificacion/tla/correr-tlc.mjs Idempotencia` |
| M3 | Notas: Σ notas de crédito vigentes ≤ total del original; un original anulado no tiene notas vigentes; un ANULADO nunca cambia | TLC, 473 556 estados distintos, diámetro 49 | demostrado en el modelo; 4 mutantes dan contraejemplo | 2 cajas × 2 notas (montos 1-2) sobre un total de 3, 2 anuladores, 2 caídas | `node verificacion/tla/correr-tlc.mjs NotasAnulacion` |
| M4 | Cuota: nunca más de L documentos confirmados en el mes (en demo, de por vida); `api_uso` = documentos confirmados | TLC, 46 316 estados distintos (demo: 13 236), diámetro 36 | demostrado en el modelo; 3 mutantes dan contraejemplo | 3 solicitudes × 2 intentos, L = 2, 2 meses, 2 caídas | `node verificacion/tla/correr-tlc.mjs CuotaMensual` |

## Parte A: aritmética (z3)

### Modelo

`z3/modelo.mjs` traduce el código a enteros matemáticos de z3 (`Int`), que coinciden con `bigint` (sumas, productos y
comparaciones exactos, sin desbordamiento):

- `dividirRedondeando(n, d)`: `negativo = (n < 0) xor (d < 0)`, `q = (2|n| + |d|) div (2|d|)`, signo. El `div` de z3
  solo se aplica a numerador ≥ 0 y divisor > 0, donde coincide con la división truncada de `bigint`.
- `impuestoArt9(base, tasa) = dividirRedondeando(base × tasa, 100)`.
- `baseDesdePrecioConISV(T, tasa)`: la cota inicial del código y el ciclo `while`, desenrollado. P2.0 demuestra que el
  ciclo termina en a lo sumo 2 vueltas para todo `0 ≤ T ≤ 10^15 − 1` (y que 1 vuelta no basta), así que el modelo
  desenrollado es exactamente el ciclo en todo el rango.
- `calcularCentavos`: totales a partir de los cuatro importes netos por grupo de tasa (ISV15, ISV18, GRAVADO0, EXENTO)
  y de las opciones `preciosIncluyenISV` y `exonerado`; tope de `validarLineas`.

**Fidelidad.** Cada script compara el modelo de z3 (evaluado con `simplify`) con el código real en muestras
reproducibles: 2 099 pares para `dividirRedondeando` (la mitad empates exactos) y 400 documentos para
`calcularCentavos` (varias líneas con cantidades y precios de 4 decimales y descuentos, y montos cerca del tope, en
los 4 modos). 0 diferencias.

### Qué se demostró

Rangos: montos `0 … MONTO_MAXIMO_CENTAVOS` (10^15 − 1 centavos); cantidad y precio escalados hasta
`Number.MAX_SAFE_INTEGER × 10^4`; las propiedades de `dividirRedondeando` también para **todo** entero.

- **P3 `dividirRedondeando`**: el resultado es el entero más cercano a `n/d`; en un empate exacto se aleja de cero; el
  signo es el de `n/d`; `f(−n, d) = −f(n, d)`; y la especificación determina un único entero (no es una especificación
  floja). P3.6: lo mismo sin cota, para todo `n` y todo `d ≠ 0`.
- **P2 ISV (Art. 9)**. Lo que implementa `impuestoArt9`, en centésimos de centavo con `e = base × tasa`:
  `ISV = ⌊e/100⌋` si `e mod 100 < 50` y `⌊e/100⌋ + 1` si `e mod 100 ≥ 50`, es decir, una fracción menor de 0.005
  baja y una de 0.005 o más sube (el Art. 9 dice que «podrá subirse»; el código siempre sube). Por tanto
  `base·tasa − 50 < 100·ISV ≤ base·tasa + 50`: el ISV impreso nunca pasa del exacto más medio centavo.
- **P2 precio con ISV incluido** (`baseDesdePrecioConISV`): `ISV = impuestoArt9(base)`; `base + ISV ≤ T` (nunca se
  cobra más que el precio); el ajuste `T − base − ISV` es 0 o 1 centavo por tasa; la base es la mayor posible; si
  existe una base exacta el ajuste es 0; `f(b) = b + ISV(b)` crece de 1 en 1 o de 2 en 2. P2.3: el ajuste es periódico
  (período 23 al 15 % y 59 al 18 %); en un período el código real necesita ajuste en 3 de 23 totales (13.04 %) y en 9
  de 59 (15.25 %), lo que confirma el «≈13 %» y «≈15 %» del comentario.
- **P1 totales** (`calcularCentavos`, los 4 modos):
  `total = gravado15 + gravado18 + gravado0 + exento + exonerado + isv15 + isv18`, y `ajustePorRedondeo` **no** forma
  parte del total; sin ISV incluido `total = ΣG + ISV(G15) + ISV(G18)`; con ISV incluido
  `total + ajustePorRedondeo = ΣG` (la suma de precios cobrados) con ajuste ∈ {0, 1} por tasa; exonerado: sin ISV ni
  ajuste y `total ≤ ΣG`; el ISV impreso es `impuestoArt9` del gravado impreso; y el tope de `validarLineas` (medido con
  precios sin ISV y sin exoneración) garantiza `0 ≤ total ≤ 10^15 − 1` en los 4 modos, como dice su comentario.
  P1.8: el importe de una línea está a medio centavo o menos de `cantidad × precio` y nunca es negativo.
- **No vacuidad.** Antes de cada prueba se comprueba que las hipótesis sean satisfacibles. Y cada familia tiene
  mutantes que **sí** dan contraejemplo: empates hacia cero, truncar, ISV con techo, base sin el ciclo (redondeada o
  truncada).

### Supuestos y fuera del modelo

- P1 parte de los importes por grupo: las propiedades valen para cualquier combinación de líneas, porque los totales
  solo dependen de esas cuatro sumas. La condición de `decimalRepresentable` que pasa por `Number` (ida y vuelta del
  decimal) no se modela: solo restringe más las entradas, así que las propiedades valen también con ella.
- No se modela la salida en `number` (`deCentavos`, `Number(x) / 100`) ni la lectura de texto (`parsearDecimal`).
- Que el Art. 9 permita **siempre** subir con fracción ≥ 0.005 es la lectura del código; z3 demuestra que el código hace
  exactamente eso, no la interpretación legal.

### Propiedad 4: montos en letras

`z3/letras.mjs` no usa z3: un analizador escrito desde la gramática de los numerales del español (no desde `letras.ts`)
lee cada texto y debe recuperar el monto exacto, y además exige la gramática: apócope ante sustantivo (UN, VEINTIÚN;
nunca UNO ni VEINTIUNO), «MIL» y no «UN MIL», «CIEN» solo y «CIENTO» con complemento, «Y» solo tras 30 o más,
MILLÓN/BILLÓN en singular solo con 1, «DE» antes de la moneda solo tras MILLÓN, MILLONES, BILLÓN o BILLONES, moneda en
singular solo con 1 entero y centavos «NN/100». Antes de usarlo se comprueba que rechaza 15 textos mal formados.

Casos: los 1 000 000 de enteros de 0 a 999 999 (exhaustivo, con centavos variados), los 100 centavos sobre 7 enteros
representativos, 29 624 combinaciones de bloques difíciles por escala (billones × millones × miles × unidades),
200 000 montos aleatorios hasta `MONTO_MAXIMO_CENTAVOS` y el máximo exacto, 20 000 en dólares y 20 000 por
`montoEnLetras` con texto decimal: **1 270 325 casos, 0 errores**. Fuera: no se recorren todos los montos hasta 10^15
(solo muestras por encima del millón), y no se juzga el estilo más allá de las reglas listadas.

## Parte B: concurrencia (TLA+)

Supuestos comunes:

- PostgreSQL con READ COMMITTED (el `BEGIN` sin opciones de `AlmacenPostgres.transaccion`): cada lectura ve lo
  confirmado en ese momento; las escrituras de una transacción solo se ven al confirmar. Un candado (`FOR UPDATE`,
  `pg_advisory_xact_lock`, la fila de un UPSERT) se suelta al COMMIT o al ROLLBACK.
- Una caída del proceso o de la base dentro de una transacción equivale a ROLLBACK. Las caídas están acotadas
  (`MaxCaidas`), igual que los intentos de cada proceso.
- Los pasos de cada transacción son atómicos al grano de una sentencia SQL. La unicidad y los disparadores se
  comprueban al confirmar (en Postgres, el segundo en insertar espera al primero y falla si este confirma: el
  resultado es el mismo).
- Las variables locales que ya no se van a leer se ignoran con una vista (`VIEW Vista`): reduce el espacio sin perder
  comportamientos. Los números de «estados distintos» son de esa vista.
- Los diámetros de este documento se midieron con `-workers 1`. Con varios hilos (`-workers auto`, lo que usa
  `correr-tlc.mjs`) TLC puede informar la profundidad con una unidad de diferencia, y la traza de un contraejemplo no es
  siempre la más corta; el número de estados distintos de una corrida completa no cambia.
- `SQLite` (`BEGIN IMMEDIATE`, un candado de escritura para toda la base) es un caso más serializado que el de
  Postgres: lo que vale con candados por serie vale con uno global. No se modela aparte.

Cada modelo tiene un `.tla` y un `.cfg` fiel (todos los interruptores en `TRUE`); las variantes son `.cfg` con uno
o más interruptores apagados. `tla/correr-tlc.mjs` lista qué se espera de cada una.

### M1. Correlativos (`tla/Correlativos.tla`)

Procesos: 3 cajas (`emitirConOriginal`: `reloj()` fuera de la transacción → BEGIN → `bloquearSerie` con
`FOR UPDATE` → `FECHA_ANTERIOR_AL_ULTIMO` → lectura de autorizaciones → `elegirAutorizacion` → INSERT del documento y
UPSERT de la serie → COMMIT), un proceso que registra la segunda autorización mientras las cajas emiten
(`registrarAutorizacionConAvisos`, que bloquea las series del punto) y uno que anula (`anular`, que recalcula
`ultima_fecha`). El reloj avanza en cualquier momento. Caídas de un proceso o de toda la base en cualquier paso.

Invariantes: `SinDuplicados`, `SinHuecos` (todo número sin documento por debajo de uno consumido es de una
autorización ya vencida el día en que se emitió el siguiente, o de ninguna autorización registrada), `DentroDelRango`,
`FechaDentroDelLimite`, `SerieCubreLoEmitido`, `OrdenCronologico` (entre documentos EMITIDOS) y la propiedad de acción
`SerieNoRetrocede`. Todas se cumplen: 5 807 404 estados generados, 1 266 734 distintos, diámetro 34.

| Variante | Qué se quita | Resultado |
|---|---|---|
| `mut_sin_bloqueo` | `FOR UPDATE`, `UNIQUE (identificador, correlativo)` y el disparador `fhn_serie_solo_avanza` | contraejemplo de `SinDuplicados` |
| `mut_serie_retrocede` | lo mismo | contraejemplo de `SerieNoRetrocede` |
| `mut_serie_no_cubre` | lo mismo | contraejemplo de `SerieCubreLoEmitido` |
| `mut_reserva_aparte` | reservar el número en una transacción y guardar el documento en otra | contraejemplo de `SinHuecos` (caída entre las dos) |
| `mut_sin_vigencia` | el filtro de autorizaciones vencidas | contraejemplo de `FechaDentroDelLimite` |
| `mut_sin_fin_de_rango` | la condición `rangoFinal >= siguiente` | contraejemplo de `DentroDelRango` |
| `mut_sin_cronologia` | `FECHA_ANTERIOR_AL_ULTIMO` | contraejemplo de `OrdenCronologico` |
| `sin_bloqueo_con_unico` | solo el `FOR UPDATE` (quedan `UNIQUE` y el disparador), con 2 cajas | se cumplen todas (179 003 estados): la unicidad y el disparador bastan para la seguridad; el `FOR UPDATE` evita los errores y reintentos |
| `instante` | nada: se comprueba `ConfirmadoDentroDelLimite` | **contraejemplo** (ver «Contraejemplos») |

Fuera del modelo: `ultimoEmitidoAntes` (series migradas), las autorizaciones de prueba y el paso de prueba a real,
`RELOJ_ADELANTADO_SOSPECHOSO` (se supone el salto confirmado), `corregirFechaAdelantada`, más de una serie y más de dos
autorizaciones. Las autorizaciones se registran en orden de rango (no se modela registrar un rango que ya quedó por
debajo del último correlativo consumido).

### M2. Idempotencia (`tla/Idempotencia.tla`)

Ruta `POST /v1/documentos` de `packages/api/src/app.ts`: `buscarPrevia` en una transacción de lectura; BEGIN;
`pg_advisory_xact_lock(hash(tenant, clave))`; `buscarPrevia` otra vez (si hay ganadora, ROLLBACK y `repetir`);
emisión con `FOR UPDATE` de la serie; `INSERT INTO api_idempotencia … ON CONFLICT DO NOTHING` (si `rowCount = 0`,
CONFLICTO, ROLLBACK, se relee la fila y `repetir`); COMMIT; respuesta. Las caídas pueden ocurrir también después del
COMMIT y antes de la respuesta; el cliente reintenta con la misma clave y el mismo cuerpo.

Invariantes: `AloSumoUnDocumento`, `Respuestas201Coinciden` (y el número es el de un documento confirmado),
`HuellaRespetada` (201 solo con la huella guardada; 422 con otra) y `SinError500`. Se cumplen: 7 753 estados distintos,
diámetro 24.

| Variante | Qué se quita | Resultado |
|---|---|---|
| `sin_candado` | el candado consultivo | se cumplen (27 928 estados): el `ON CONFLICT` con la clave primaria basta solo |
| `sin_unico` | la clave primaria de `api_idempotencia` | se cumplen: el candado consultivo basta solo |
| `mut_sin_candado_ni_unico` | los dos | contraejemplo de `AloSumoUnDocumento` |
| `mut_sin_revisar_filas` | sin candado, y se ignora `rowCount = 0` | contraejemplo de `Respuestas201Coinciden` |
| `mut_sin_comparar_huella` | `repetir()` no compara la huella | contraejemplo de `HuellaRespetada` |
| `mut_sin_releer` | sin candado, y tras CONFLICTO no se relee la ganadora | contraejemplo de `SinError500` |

Conclusión: el candado consultivo y el `ON CONFLICT` son defensas redundantes entre sí; cualquiera de las dos sostiene
los cuatro invariantes.

Fuera del modelo: un solo tenant y un solo ámbito. Los ámbitos de caja (`punto = establecimiento-punto`) y de admin
(`punto = ''`) son espacios de claves distintos por diseño: una llave admin que repite la clave que usó una caja emite
otro documento, y una caja puede repetir la respuesta de una clave admin si el documento es de su punto. También fuera:
la compactación de respuestas y la validación previa del cuerpo.

### M3. Notas de crédito y anulación (`tla/NotasAnulacion.tla`)

Un original (serie F, total 3) y dos cajas que emiten notas en sus propias series (N1, N2): `bloquearSeries` toma la
serie de la nota y luego la del original (notas primero, como el orden total del código); se lee el original
(`REFERENCIA_ANULADA`), luego las notas de crédito vigentes (`NOTA_SUPERA_ORIGINAL`), se inserta y se confirma. Un
proceso anula notas (también notas ya anuladas) y otro anula el original: `anular` bloquea solo la serie del documento,
lo relee (`YA_ANULADO`), revisa las notas vigentes (`DOCUMENTO_CON_NOTAS`) y actualiza (disparador
`fhn_solo_anular`). Cada anulación deja un sello distinto, así que reanular se detecta.

Invariantes: `SaldoRespetado`, `OriginalAnuladoSinNotas` y la propiedad de acción `AnuladoInmutable`. Se cumplen:
2 146 937 estados generados, 473 556 distintos, diámetro 49.

| Variante | Qué se quita | Resultado |
|---|---|---|
| `mut_sin_bloqueo_original` | la nota no bloquea la serie del original | contraejemplo de `SaldoRespetado` (dos cajas acreditan 2 + 2 > 3) |
| `mut_sin_bloqueo_original_anulacion` | lo mismo | contraejemplo de `OriginalAnuladoSinNotas` |
| `mut_sin_revisar_notas` | `DOCUMENTO_CON_NOTAS` | contraejemplo de `OriginalAnuladoSinNotas` |
| `sin_ya_anulado` | `YA_ANULADO` del núcleo | se cumplen: el disparador basta solo |
| `mut_reanular` | `YA_ANULADO` y el disparador | contraejemplo de `AnuladoInmutable` |

Fuera del modelo: los topes por tasa (gravado e ISV al 15 % y 18 %), las notas de débito y las notas sobre notas, la
moneda extranjera, y el original fuera del almacén (`AVISO_ORIGINAL_EXTERNO`). Los montos se modelan como enteros
pequeños.

### M4. Cuota mensual (`tla/CuotaMensual.tla`)

`alEmitir`: `INSERT INTO api_uso … ON CONFLICT (tenant, mes) DO UPDATE SET documentos = documentos + 1 RETURNING
documentos`; si pasa del límite, 429 y ROLLBACK. El mes sale de la fecha de emisión, tomada antes de la transacción; el
reloj pasa de un mes al siguiente. En el entorno demo se suma `api_uso` de todos los meses y cada transacción de
escritura toma antes el candado consultivo `fhn-api-demo-life`.

Invariantes: `NuncaSobreElLimite` y `ContadorExacto`. Se cumplen: 46 316 estados distintos, diámetro 36; en demo,
13 236 estados distintos, diámetro 34.

| Variante | Qué se quita | Resultado |
|---|---|---|
| `mut_sin_bloqueo_fila` | el UPSERT atómico (se lee, se suma en la aplicación y se escribe) | contraejemplo de `NuncaSobreElLimite` |
| `mut_contador` | lo mismo | contraejemplo de `ContadorExacto` (actualización perdida) |
| `mut_demo_sin_candado` | en demo, el candado consultivo del entorno | contraejemplo de `NuncaSobreElLimite`: dos emisiones en meses distintos (filas distintas de `api_uso`) pasan el cupo de por vida a la vez |

El último muestra que, en el entorno demo, el candado `fhn-api-demo-life` (cuyo comentario habla de la purga) también
es lo que impide pasar el cupo de por vida a la vuelta de mes.

## Contraejemplos y observaciones

### C1. La fecha de emisión se toma antes de esperar el bloqueo de la serie (abierto)

- **Dónde**: `packages/core/src/emision.ts:401-404` (`emitirConOriginal`): `const ahora = reloj()` y
  `const hoy = hoyHonduras(opciones)` se calculan **antes** de `config.almacen.transaccion(...)`, es decir, antes de
  esperar la conexión y el `FOR UPDATE` de la serie. `elegirAutorizacion` (línea 453, filtro de la línea 283) decide la
  vigencia con ese `hoy`. La API hace lo mismo a través de `opciones: { reloj }` (`packages/api/src/app.ts:1460`), con
  la espera adicional del candado consultivo de idempotencia.
- **Contraejemplo de TLC** (`resultados/tlc/Correlativos_instante.txt`): una caja toma `hoy = 1` (último
  día de la autorización 1-2), el reloj pasa al día 2, la caja obtiene el bloqueo, elige la autorización 1 y confirma el
  documento 1 con `fecha = 1` el día 2.
- **Reproducción con el código real**: `node --test verificacion/contraejemplos/fecha-antes-del-bloqueo.test.mjs`.
  Entrada: autorización `000-001-01`, rango 1-100, `fechaLimiteEmision: '2026-11-18'`; otra transacción tiene la serie;
  la caja llama a `emitir` a las 23:59:59 del 18 (hora de Honduras, `2026-11-19T05:59:59Z`); el reloj pasa a las
  00:00:02 del 19 antes de que la otra transacción termine.
  - Esperado: ningún documento se confirma después del 18 (una emisión que empieza a las 00:00:02 se rechaza con
    `AUTORIZACION_VENCIDA`, y la prueba lo comprueba).
  - Obtenido: se confirma `000-001-01-00000001` el 19, con `fechaEmision: '2026-11-18'` y el instante de la bitácora
    `2026-11-19T05:59:59.000Z` (el de antes de la espera).
- **Alcance**: la ventana es el tiempo entre `reloj()` y el COMMIT (normalmente milisegundos; más si la serie está
  ocupada o la base lenta). El documento queda con la fecha del último día de vigencia y la bitácora no muestra el
  desfase. El invariante que el código sí promete, «la fecha de emisión impresa ≤ fecha límite», se cumple:
  lo comprueba `FechaDentroDelLimite` en el modelo M1, igual que el orden cronológico. No se corrige aquí: la prueba queda como contraejemplo
  abierto (falla mientras el comportamiento exista). Un arreglo posible es volver a leer el reloj después de
  `bloquearSeries` (dentro de la transacción) y usar ese instante para la elección y el documento.

### Observaciones (no son fallas)

- **Defensas redundantes**: en M1, la clave única y el disparador `fhn_serie_solo_avanza` bastan para la seguridad sin
  el `FOR UPDATE` (con 2 cajas); en M2, el candado consultivo y el `ON CONFLICT DO NOTHING` sostienen cada uno solo los
  invariantes de idempotencia; en M3, el disparador `fhn_solo_anular` basta sin `YA_ANULADO`.
- **Cupo de la demo**: sin el candado consultivo del entorno demo, dos emisiones en meses distintos pasan el cupo de por
  vida (M4 `mut_demo_sin_candado`). El código actual lo toma en toda escritura, así que el invariante se cumple; vale la
  pena que el comentario de `exigirDemoVigenteParaEscritura` diga que también protege el cupo.

## Qué queda sin demostrar

- **Tamaños mayores**: TLC demuestra los invariantes para las constantes de cada `.cfg` (3 cajas, 4 números, 3 días…),
  no para cualquier número de procesos ni de documentos. Con 3 cajas y sin `FOR UPDATE`, el espacio pasa de 12
  millones de estados distintos y no se agotó en 4 minutos; esa variante se corre con 2 cajas.
- **El código frente al modelo**: los modelos TLA+ se escribieron leyendo el código; que el código haga exactamente lo
  del modelo no está demostrado (sí lo está para la aritmética de z3, por la comparación con el código real). La
  batería `ejecutarContratoAlmacen` y `pnpm test:pg` prueban la concurrencia real, con otra técnica.
- **Aislamiento**: solo READ COMMITTED. Los reportes con `soloLectura` (REPEATABLE READ) no se modelan.
- **Fuera de los modelos** (ver cada modelo): series migradas, modo de prueba, salto de fecha, corrección de fecha
  adelantada, topes por tasa de las notas, notas de débito, moneda extranjera, ámbitos de idempotencia distintos,
  compactación de respuestas, webhooks y bitácora de la API.
- **Aritmética**: la salida en `number` (`deCentavos`) y la lectura de decimales en texto (`parsearDecimal`) no se
  modelan en z3; `sugerirPrecioSinAjuste` tampoco (su terminación no está demostrada aquí).
- **Letras**: exhaustivo solo hasta 999 999 lempiras; por encima, solo las combinaciones de bloques por escala y las muestras aleatorias.
