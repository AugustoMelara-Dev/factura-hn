# Rendimiento por operación: antes, después y piso físico

Medido el 4 de diciembre de 2026 en un equipo de desarrollo con Windows 11 (20 núcleos, Node 24.22.1) y PostgreSQL
16.16 en Docker Desktop (4 CPU). Se compara la base `cfca03b` con la versión actual, en el mismo equipo, con la misma
semilla y una base de datos nueva en cada corrida, alternando: base, actual, base, actual… tres rondas. Las cifras son
la mediana de las tres rondas; el detalle de cada ronda está abajo.

```bash
pnpm --filter @factura-hn/api exec tsx bench/operaciones.ts <memoria|sqlite|postgres> n=400 semilla=1 cajas=8
pnpm --filter @factura-hn/api exec tsx bench/http.ts n=300 semilla=1 cajas=8           # API REST de punta a punta
pnpm --filter @factura-hn/api exec tsx bench/http.ts n=20 contar=1                      # consultas por operación
pnpm --filter @factura-hn/api exec tsx bench/piso-postgres.ts                           # piso de Postgres
pnpm --filter @factura-hn/api exec tsx bench/piso-sqlite.ts                             # piso de SQLite
```

`operaciones.ts` mide el SDK con su almacén (Postgres con RLS y el rol de la aplicación, como la API). `http.ts` mide
la API en proceso, con Postgres, una solicitud a la vez salvo «8 cajas».

## Resultados (mediana, en ms)

| Operación | SQLite antes → después | Postgres (SDK) antes → después | HTTP + Postgres antes → después |
|---|---|---|---|
| Emitir factura | 1,35 → 1,15 (1,2×) | 24,6 → 9,0 (2,7×) | 51,8 → 27,5 (1,9×) |
| Nota de crédito | 1,48 → 1,09 (1,4×) | 39,9 → 20,8 (1,9×) | 67,8 → 35,7 (1,9×) |
| Anulación | 1,21 → 0,85 (1,4×) | 23,4 → 19,2 (1,2×) | 37,1 → 24,0 (1,5×) |
| Con 4 500 documentos en la serie: anulación | 26,9 → 1,6 (16,6×) | 96,4 → 14,0 (6,9×) | — |
| Con 4 500 documentos: nota de crédito | — | 116,1 → 16,7 (7,0×) | — |
| Con 4 500 documentos: emitir | — | 44,0 → 12,5 (3,5×) | — |
| Consulta | 0,03 → 0,03 | 4,85 → 3,26 (1,5×) | 12,5 → 9,6 (1,3×) |
| PDF | 2,68 → 2,67 (igual) | 2,66 → 2,65 (igual) | 15,6 → 12,2 (1,3×) |
| Ventas por segundo con 8 cajas | 678 → 908 (1,3×) | 176 → 472 (2,7×) | 80 → 107 (1,3×) |

Las filas de Postgres y HTTP son de la versión con el esquema v6. El esquema v7 (ver abajo) solo cambia cómo se buscan
las notas de un documento; con pocos documentos no se nota (una segunda serie de tres rondas, con el equipo más
cargado, dio Postgres anular 37,8 → 18,9 ms y nota de crédito 47,1 → 23,6 ms), y con muchos es la diferencia de las
filas de 4 500 documentos.

Consultas a Postgres por operación HTTP: emitir 41 → 18, nota de crédito 45 → 21, anulación 17 → 11, consulta y PDF
10 → 6.

En memoria (sin almacén real), emitir, notas, anulación y PDF quedan iguales (0,2 a 2,7 ms); la consulta pasa de 0,08
a 0,03 ms y 8 cajas, de 2 383 a 2 885 ventas por segundo.

### Qué cambió

- **Postgres:** cada transacción abre con un solo viaje (`BEGIN` con el nivel de aislamiento, `SET LOCAL ROLE` y
  el tenant de RLS juntos), bloquea la serie (`FOR UPDATE`) antes de leer las autorizaciones, lee las autorizaciones
  del punto una vez por transacción, junta lecturas en CTE y tiene un índice parcial para la última fecha (esquema
  v6). Los bloqueos, las transacciones, el RLS y el `fsync` del commit son los mismos.
- **Postgres, esquema v7:** las notas de un documento se buscan por una columna generada (`referencia`) con su
  índice. Antes se buscaban por una expresión sobre el JSON: con RLS, PostgreSQL no usa un índice para una condición
  con operadores JSON (no son «leakproof»), así que anular o emitir una nota de crédito recorría todo el tenant y
  tardaba más con cada documento (96 ms con 4 500 en la serie; 133 ms la consulta sola con 11 000 en el tenant). Fuera
  de la aplicación no se veía: un superusuario no pasa por RLS. La prueba
  `packages/postgres/test/regresiones/notas-con-rls.test.ts` pide el plan con el rol de la aplicación.
- **SQLite:** sentencias preparadas reutilizables y un índice para la última fecha al anular (esquema v4). Antes, anular
  leía toda la serie: con 4 500 documentos tardaba 27 ms; ahora 1,6 ms, sin depender de cuántos haya.
- **API:** emitir lee la llave, el tenant y la clave de idempotencia en una sola transacción de lectura, y el uso del
  mes se cuenta en la misma sentencia que guarda la clave. La llave se sigue leyendo de la base en cada solicitud (sin
  caché: una llave revocada deja de funcionar en la solicitud siguiente).
- **Memoria:** el almacén deshace una transacción fallida con un registro de cambios en vez de copiar todo el estado.

## Piso físico

Medido en el mismo equipo (`piso-postgres.ts`, `piso-sqlite.ts`):

| Medida | Mediana | p99 |
|---|---|---|
| Postgres: un viaje (`SELECT 1`) | 1,51 ms | 3,61 ms |
| Postgres: un INSERT confirmado (commit con `fsync`) | 2,56 ms | 6,34 ms |
| Postgres: `BEGIN` + INSERT + `COMMIT` en 3 viajes | 5,29 ms | 9,75 ms |
| SQLite (WAL, `synchronous = FULL`): transacción mínima con un INSERT | 0,81 ms | 1,89 ms |
| Núcleo sin almacén (CPU de una emisión) | 0,36 ms | 1,3 ms |

Lo mínimo que una emisión necesita sin debilitar ninguna garantía:

- **SQLite:** una transacción durable (0,81 ms) más el cálculo del núcleo (0,36 ms): unos 1,2 ms. Hoy tarda 1,15 ms,
  en el piso. 100× sobre la base (1,35 ms) serían 0,014 ms, menos que un solo commit con `fsync`.
- **Postgres (SDK):** bloquear la serie y guardar el documento dependen uno del otro (el número sale del bloqueo), así
  que son al menos dos viajes más el commit durable: unos 1,5 + 1,5 + 2,6 ms, más el núcleo, ≈ 6 ms. Hoy tarda 9 ms. El
  máximo posible sobre la base (24,6 ms) es unas 4×; 100× serían 0,25 ms, menos que un solo viaje.
- **HTTP + Postgres:** además de lo anterior, leer la llave en cada solicitud (sin caché que pueda servir una llave
  revocada) y la clave de idempotencia: al menos un viaje más, ≈ 8 ms. Hoy tarda 27 ms, con 18 consultas. Lo que
  queda entre 27 y 8 ms son viajes: bajar de ahí exige llevar la emisión completa a una función de la base o juntar
  la autenticación y la emisión en una transacción. El máximo posible sobre la base (51,8 ms) es unas 6×; 100× serían
  0,5 ms, menos que un solo viaje a la base.

## Detalle por ronda (mediana de cada corrida, ms)

| Operación | Base: rondas 1 / 2 / 3 | Actual: rondas 1 / 2 / 3 |
|---|---|---|
| SQLite emitir | 1,40 / 1,32 / 1,35 | 1,09 / 1,15 / 1,25 |
| SQLite nota de crédito | 1,51 / 1,40 / 1,48 | 1,08 / 1,09 / 1,24 |
| SQLite anular | 1,23 / 1,21 / 1,13 | 0,77 / 0,85 / 0,88 |
| SQLite 8 cajas | 11,91 / 10,67 / 11,09 | 8,24 / 8,40 / 9,18 |
| Postgres emitir | 24,63 / 23,45 / 25,27 | 8,99 / 8,54 / 10,13 |
| Postgres nota de crédito | 39,88 / 35,79 / 43,67 | 20,43 / 20,79 / 21,42 |
| Postgres anular | 26,56 / 22,35 / 23,35 | 20,98 / 19,15 / 19,08 |
| Postgres consulta | 4,85 / 4,67 / 7,46 | 3,16 / 3,26 / 3,76 |
| Postgres 8 cajas | 42,71 / 30,81 / 44,09 | 13,30 / 17,56 / 15,12 |
| HTTP emitir | 51,79 / 49,75 / 76,83 | 26,99 / 27,45 / 34,74 |
| HTTP nota de crédito | 67,78 / 60,44 / 80,81 | 35,63 / 35,69 / 38,84 |
| HTTP anular | 37,13 / 29,83 / 37,61 | 23,30 / 24,03 / 24,64 |
| HTTP consulta | 12,48 / 11,44 / 14,90 | 7,98 / 9,57 / 12,41 |
| HTTP PDF | 14,41 / 15,59 / 24,07 | 10,85 / 12,17 / 18,56 |
| HTTP 8 cajas | 86,34 / 86,87 / 168,41 | 54,79 / 60,26 / 86,92 |

En cada ronda, la versión actual es más rápida que la base en todas las filas. En casi todas, además, la peor ronda
actual es mejor que la mejor de la base; las excepciones son HTTP consulta, PDF y 8 cajas, donde las rondas se
solapan (el ruido de una solicitud HTTP en este equipo es de varios milisegundos).
