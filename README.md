# planner_scale

Planificador visual para cualquier proyecto: tablero, roadmap, decisiones y flujos (Mermaid), en una página sin
build y un `plan.json` que tú y tu agente de IA (Claude Code, Codex, Gemini, opencode…) editan a la vez.
Solo necesita Node.

## Instalar en un proyecto

Desde la raíz del proyecto:

```sh
curl -fsSL https://raw.githubusercontent.com/garoford/planner_scale/main/install.sh | sh
```

Crea `plan/` y añade una línea al `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` del proyecto para que el agente lea
`plan/AGENTS.md` (si no hay ninguno, crea `AGENTS.md` y `CLAUDE.md`). Además hace un barrido bruto único de los
CLIs de agentes y modelos instalados en tu máquina (`plan/data/runners.json`, ignorado por git) para no perder
tiempo escaneando en cada orquestación. Volver a ejecutarlo actualiza el planner y conserva tu `plan.json`,
`runners.json` y `board.jsonl`.

Abrir: `node plan/server.js` → http://localhost:5171

## Ejecución en colmena (multi-agente)
- Clasifica tus modelos detectados una sola vez en `alto`, `medio` y `bajo` (lo hace tu agente orquestador en su
  primera ejecución o tú desde la vista **Colmena** / `node plan/cli.js tier <nivel> <cli:modelo>…`).
- Asigna `--tier`, `--deps` y `--scope` (rutas exclusivas por tarjeta) y lanza `node plan/cli.js swarm` (o desde
  la pestaña **Colmena** en la web).
- Cada tarjeta corre en su propio `git worktree` aislado, comparte contratos y `HOLD`s en `plan/data/board.jsonl`,
  salta automáticamente a otro CLI si uno agota cuota y se integra a la rama principal con un integrador único.

## Este repo
- `plan/`: el producto. Es lo único que se instala.
- `install.sh`: el instalador.
- `ejemplos/`: formas de trabajar opcionales (p. ej. repartir tarjetas entre modelos). Se copian a mano al
  `AGENTS.md` de un proyecto si se quieren.
- `.claude/`, `skills-lock.json`, `AGENTS.md`: el taller para desarrollar el planner (skills de diseño
  `antislop`). No se instalan.
