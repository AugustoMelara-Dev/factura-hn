# @factura-hn/postgres

`AlmacenFiscal` de [factura-hn](https://www.npmjs.com/package/factura-hn) sobre PostgreSQL 13 o superior con `pg`. Es el almacén de la API
y de instalaciones con varias cajas.

<!-- declaraciones:
import type { DocumentoEntrada } from 'factura-hn';
declare const entrada: DocumentoEntrada;
-->
```ts
import pg from 'pg';
import { emitir } from 'factura-hn';
import { AlmacenPostgres } from '@factura-hn/postgres';

const almacen = new AlmacenPostgres(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
await almacen.migrar(); // idempotente; seguro en cada arranque y entre réplicas
// `entrada` es la venta (un DocumentoEntrada: emisor, cliente y líneas). El CAI ya está registrado en la base
// (registrarAutorizacion, una sola vez).
const doc = await emitir(entrada, { almacen, establecimiento: '000', puntoEmision: '001' });
```

## Qué garantiza

- **Sin huecos ni repetidos.** La serie de cada identificador (`NNN-NNN-TT`) se bloquea con
  `SELECT … FOR UPDATE`. Las cajas y réplicas se serializan por serie, no globalmente.
- **Todo o nada.** Si algo falla dentro de la transacción, `ROLLBACK` y el número no se consume.
- **La base se protege sola.** Hay disparadores que impiden borrar documentos o autorizaciones, cambiar un
  documento emitido salvo para anularlo (Art. 41) y hacer retroceder la serie.
- **Multi-tenant listo.** Cada fila lleva `tenant` (por defecto `''`, un solo negocio). Cada transacción
  fija `factura_hn.tenant` con `set_config(…, true)`, que dura solo esa transacción. Las políticas RLS de la
  API alojada se apoyan en ese valor. `almacen.paraTenant(id)` da el almacén de otro tenant sobre
  el mismo pool.

El documento se guarda como `json`, no `jsonb`, para que se lea exactamente como se emitió.

Pasa la batería de contrato de `factura-hn/pruebas`, incluidas 50 emisiones concurrentes desde 5 pools.

### Migrar al esquema v5

Ejecuta `migrar()` como dueño de las tablas, antes de servir con la nueva versión. Programa una ventana:
el cambio obtiene un bloqueo exclusivo y comprueba el estado y la constancia de anulación de **todas**
las filas, incluso bajo `FORCE ROW LEVEL SECURITY`. No hace falta desactivar las políticas ni usar
`BYPASSRLS`. La API ejecuta primero esta migración con `migrarApi`; sin conexión de migración, el
arranque exige la protección ya instalada.

Si falla la restricción `fhn_documentos_estado_json`, la transacción revierte y no registra `esquema-v5`.
Mantén detenidas las escrituras y conserva un respaldo y la bitácora. Revisa las discrepancias con el
responsable fiscal en el contexto autorizado de cada tenant, contrastando el documento y su constancia.
La migración no elige cuál estado es correcto ni cambia históricos. No marques la versión manualmente:
la puesta en servicio queda pendiente de una resolución documentada y una validación completa.

Documentación: [persistencia](https://github.com/AugustoMelara-Dev/factura-hn/blob/main/docs/persistencia.md) y
[guía del SDK](https://augustomelara-dev.github.io/factura-hn/guias/sdk/).
