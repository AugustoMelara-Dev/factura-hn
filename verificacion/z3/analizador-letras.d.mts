/** Tipos de `analizador-letras.mjs`, para importarlo desde las pruebas en TypeScript. */
export class ErrorGramatica extends Error {}
/** Texto completo «… [DE] LEMPIRAS CON NN/100» → centavos. Lanza `ErrorGramatica` si el texto no es válido. */
export function parsear(texto: string, moneda?: 'HNL' | 'USD'): bigint;
