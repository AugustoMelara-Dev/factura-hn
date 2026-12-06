import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Las pruebas corren contra el código fuente del core, sin compilarlo antes.
const core = (p: string) => fileURLToPath(new URL(`../core/src/${p}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^factura-hn\/pruebas$/, replacement: core('pruebas.ts') },
      { find: /^factura-hn$/, replacement: core('index.ts') },
    ],
  },
  // Todos los archivos comparten la misma base: uno a la vez. Las pruebas de concurrencia y de páginas encadenan
  // decenas de transacciones; 5 s (el valor por defecto) no alcanzan en un equipo o un runner cargado.
  test: { fileParallelism: false, testTimeout: 30_000, hookTimeout: 30_000 },
});
