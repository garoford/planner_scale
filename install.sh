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

accent="" reset=""
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ]; then
  accent=$(printf '\033[1;36m')
  reset=$(printf '\033[0m')
fi
step() { printf '\n  %s%s/5%s  %s\n' "$accent" "$1" "$reset" "$2"; }
note() { printf '       %s\n' "$1"; }
fail() { printf '\n  Error · %s\n' "$1" >&2; exit 1; }

printf '\n  %sPlanner%s  /  %s\n' "$accent" "$reset" "${PWD##*/}"
step 1 "Comprobar el entorno"
command -v node >/dev/null 2>&1 || fail "Instala Node.js 18 o posterior y vuelve a ejecutar el instalador."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 18 ? 1 : 0)' || fail "Se necesita Node.js 18 o posterior."
note "Node.js $(node -v) · $PWD"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' INT TERM
step 2 "Obtener Planner"
if [ -n "${PLANNER_SRC:-}" ]; then
  src="$PLANNER_SRC/plan"
  note "$src"
else
  note "GitHub · $REPO · $REF"
  # Sin límites, una conexión que GitHub deja sin respuesta cuelga el instalador para siempre.
  curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 20 --max-time 180 --retry 3 --retry-delay 2 \
    "https://codeload.github.com/$REPO/tar.gz/$REF" -o "$tmp/source.tgz" ||
    fail "No se pudo descargar Planner. Revisa la conexión y vuelve a ejecutar el instalador."
  tar -xzf "$tmp/source.tgz" -C "$tmp" || fail "No se pudo extraer la descarga."
  src=$(find "$tmp" -mindepth 2 -maxdepth 2 -type d -name plan | head -n 1)
fi
[ -n "$src" ] && [ -f "$src/index.html" ] && [ -f "$src/server.js" ] && [ -f "$src/data/plan.json" ] || fail "La descarga no contiene un Planner completo."
[ ! -L "$DEST" ] || fail "plan/ es un enlace simbólico. Elige una carpeta de proyecto."
if [ -d "$DEST" ]; then
  [ "$(cd "$src" && pwd -P)" != "$(cd "$DEST" && pwd -P)" ] || fail "Elige otro proyecto como destino."
  step 3 "Actualizar ./plan"
else
  step 3 "Instalar en ./plan"
fi
mkdir -p "$DEST/data"
# Los datos de ejecución pertenecen al proyecto de destino, incluso con PLANNER_SRC.
for file in "$src"/* "$src"/.[!.]*; do
  [ -e "$file" ] || continue
  [ "${file##*/}" = data ] || cp -R "$file" "$DEST/"
done
if [ -f "$DEST/data/plan.json" ]; then
  note "Se conserva el plan y su historial."
else
  note "Nuevo plan vacío para ${PWD##*/}"
  # Último filtro: siempre instala un plan.json limpio y vacío aunque la fuente tuviera datos de prueba.
  PROJECT_NAME=$(basename "$PWD") node -e '
    const fs = require("fs"), src = process.argv[1], dst = process.argv[2];
    let tpl = {};
    try { tpl = JSON.parse(fs.readFileSync(src, "utf8")); } catch {}
    const defCols = [
      { id: "ideas", name: "Ideas" },
      { id: "definir", name: "Por definir" },
      { id: "listo", name: "Listo para construir" },
      { id: "curso", name: "En curso" },
      { id: "hecho", name: "Hecho" },
    ];
    const defGuide = [
      "Por definir: solo lo que espera una decisión del usuario, con «Falta decidir: …» en las notas. Lo decidido va a Listo para construir.",
      "Lo que el usuario decide se registra en Decisiones.",
      "El orden de construcción lo da la fase, no la columna.",
    ];
    const fresh = {
      version: 2,
      project: process.env.PROJECT_NAME || "",
      columns: defCols,
      areas: [],
      phases: [],
      plans: [{ id: "plan-1", name: "Plan 1" }],
      cards: [],
      decisions: [],
      flows: [],
      guide: Array.isArray(tpl.guide) && tpl.guide.length ? tpl.guide : defGuide,
      updated: new Date().toISOString(),
    };
    fs.writeFileSync(dst, JSON.stringify(fresh, null, 2) + "\n");
  ' "$src/data/plan.json" "$DEST/data/plan.json"
fi

step 4 "Configurar agentes"
if [ -f "$DEST/runners.js" ] && [ -z "${PLANNER_NO_SCAN:-}" ]; then
  note "Buscando CLIs y modelos…"
  if summary=$(node "$DEST/runners.js" scan --quiet); then
    note "${summary:-Detección completada.}"
    if rank_out=$(node "$DEST/runners.js" rank 2>/dev/null | head -n 1); then
      note "$rank_out"
    fi
  else
    note "No se completó la detección. Puedes repetirla desde el chat."
  fi
else
  note "Detección de CLIs omitida."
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

note "Contexto enlazado en:$linked"
step 5 "Iniciar Planner"
if [ -n "${PLANNER_NO_START:-}" ]; then
  note "Inicio manual con node plan/server.js --local"
elif [ -f "$src/start.js" ]; then
  node "$DEST/start.js"
else
  note "Esta versión requiere inicio manual con node plan/server.js"
fi
