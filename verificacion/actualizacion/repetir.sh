#!/usr/bin/env bash
# Crea datos con la última versión publicada y actualiza a la de este repositorio, sobre la misma base.
# Uso: URL_PG=postgres://postgres@127.0.0.1:54329/fhn_actualizacion bash verificacion/actualizacion/repetir.sh
set -euo pipefail
AQUI="$(cd "$(dirname "$0")" && pwd)"
RAIZ="$(cd "$AQUI/../.." && pwd)"
TRABAJO="$(mktemp -d)"
trap 'rm -rf "$TRABAJO"' EXIT
export URL_PG="${URL_PG:-postgres://postgres@127.0.0.1:54329/fhn_actualizacion}"
VERSION="${VERSION_PUBLICADA:-0.4.0}"

(cd "$RAIZ" && pnpm --filter factura-hn --filter @factura-hn/postgres --filter @factura-hn/sqlite build >/dev/null)
for p in core postgres sqlite; do (cd "$RAIZ/packages/$p" && pnpm pack --pack-destination "$TRABAJO/paquetes" >/dev/null); done

cp "$AQUI/fase.mjs" "$TRABAJO/"
cd "$TRABAJO"
npm init -y >/dev/null
npm install --no-audit --no-fund pg "factura-hn@$VERSION" "@factura-hn/postgres@$VERSION" "@factura-hn/sqlite@$VERSION" >/dev/null
node fase.mjs preparar
node fase.mjs crear
npm install --no-audit --no-fund ./paquetes/*.tgz >/dev/null
node fase.mjs actualizar
