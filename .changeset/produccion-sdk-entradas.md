---
"factura-hn": minor
"@factura-hn/sqlite": patch
"@factura-hn/pdf": patch
---

Entradas validadas con errores que dicen qué hacer.

- Una entrada con un tipo equivocado da un `ErrorValidacion` con código, sin consumir número, en lugar de un
  `TypeError` o de un documento deformado. Códigos nuevos: `PRECIOS_INCLUYEN_ISV_FORMATO`, `MONEDA`, `ENTRADA`,
  `CLIENTE`, `LINEA`, `HORA_EMISION` e `IDENTIFICADOR`. `emitir` y `crearFacturador` validan el establecimiento y el
  punto de emisión (`PUNTO_EMISION` con un `'0001'`).
- `horaEmision`: si falta, la pone el reloj (hora de Honduras), como la fecha.
- `registrarAutorizacionConAvisos` avisa con `AVISO_AUTORIZACION_VENCIDA` si el CAI ya venció.
- `renderizarTexto` acepta un `ancho` entero de 32 a 120 columnas y si no lanza un `RangeError` claro;
  `renderizarPDF` con un formato desconocido dice cuáles hay.
- `@factura-hn/sqlite`: abrir el almacén espera (hasta `esperaMaxima`) si otra caja tiene la base ocupada.

**Cambios incompatibles:**

- `preciosIncluyenISV` solo acepta `true` o `false`: un texto como `'false'` ya no se toma como verdadero.
- Un `cliente.identificacion` con un `tipo` desconocido es error (`CLIENTE_IDENTIFICACION`) y ya no cuenta como
  identificado sobre el umbral de consumidor final.
- `noUtilizadosDelAlmacen` con un identificador que no es `NNN-NNN-TT` da `IDENTIFICADOR` en lugar de `[]`.
- Una nota de crédito no puede llevar importe exento o gravado al 0 % que el original no tenía
  (`NOTA_TASA_DISTINTA`), ni más que el original en esos grupos (`NOTA_SUPERA_ORIGINAL`).
