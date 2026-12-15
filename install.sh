#!/bin/sh
# Instala (o actualiza) el planificador en ./plan del proyecto actual.
#   curl -fsSL https://raw.githubusercontent.com/garoford/planner_scale/main/install.sh | sh
# Al actualizar se conserva plan/data/plan.json.
# PLANNER_REF=<rama|tag> para otra versión · PLANNER_SRC=<ruta> para instalar desde una copia local.
set -eu

REPO="garoford/planner_scale"
REF="${PLANNER_REF:-main}"
DEST="plan"
LINE='La planificación del proyecto vive en `plan/` (tablero, roadmap, decisiones y flujos). Al empezar una sesión ejecuta `node plan/cli.js` y lee `plan/AGENTS.md`: si el plan está vacío, empieza a planificar con el usuario.'

command -v node >/dev/null 2>&1 || echo "Aviso: el planificador necesita Node.js (no se encontró 'node')." >&2

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

if [ -n "${PLANNER_SRC:-}" ]; then
  src="$PLANNER_SRC/plan"
else
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$REF" | tar -xz -C "$tmp"
  src=$(find "$tmp" -mindepth 2 -maxdepth 2 -type d -name plan | head -n 1)
fi
[ -n "$src" ] && [ -f "$src/index.html" ] || { echo "Error: no se encontró plan/ en la descarga." >&2; exit 1; }

if [ -d "$DEST" ]; then
  action="actualizado"
  for keep in plan.json runners.json board.jsonl chats.json; do
    [ -f "$DEST/data/$keep" ] && cp "$DEST/data/$keep" "$tmp/$keep.keep"
  done
else
  action="instalado"
fi

mkdir -p "$DEST"
cp -R "$src/." "$DEST/"
for keep in runners.json board.jsonl chats.json; do
  [ -f "$tmp/$keep.keep" ] && cp "$tmp/$keep.keep" "$DEST/data/$keep"
done
if [ -f "$tmp/plan.json.keep" ]; then
  cp "$tmp/plan.json.keep" "$DEST/data/plan.json"
elif command -v node >/dev/null 2>&1; then
  # Plan nuevo: lleva el nombre de la carpeta del proyecto (se cambia luego en la página)
  PROJECT_NAME=$(basename "$PWD") node -e '
    const fs = require("fs"), f = process.argv[1], p = JSON.parse(fs.readFileSync(f, "utf8"));
    if (!p.project) { p.project = process.env.PROJECT_NAME; fs.writeFileSync(f, JSON.stringify(p, null, 2) + "\n"); }
  ' "$DEST/data/plan.json"
fi

# Barrido bruto de CLIs de agentes y modelos disponibles en esta máquina (sin clasificar tiers).
if command -v node >/dev/null 2>&1 && [ -f "$DEST/runners.js" ] && [ -z "${PLANNER_NO_SCAN:-}" ]; then
  node "$DEST/runners.js" scan --quiet || true
fi

# Contexto: que el agente del proyecto sepa que plan/ existe.
linked=""
for f in AGENTS.md CLAUDE.md GEMINI.md; do
  if [ -f "$f" ]; then
    grep -q 'plan/AGENTS.md' "$f" || printf '\n%s\n' "$LINE" >> "$f"
    linked="$linked $f"
  fi
done
if [ -z "$linked" ]; then
  printf '%s\n' "$LINE" > AGENTS.md
  printf '@AGENTS.md\n' > CLAUDE.md
  linked=" AGENTS.md CLAUDE.md (nuevos)"
fi

echo "Planificador $action en ./$DEST"
echo "Contexto enlazado en:$linked"
echo "Abrir: node $DEST/server.js  →  http://localhost:5171"
