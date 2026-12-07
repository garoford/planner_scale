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
`plan/AGENTS.md` (si no hay ninguno, crea `AGENTS.md` y `CLAUDE.md`). Volver a ejecutarlo actualiza el planner y
conserva tu `plan/data/plan.json` (si es de una versión anterior, se pone al día solo).

Abrir: `node plan/server.js` → http://localhost:5171

## Este repo
- `plan/`: el producto. Es lo único que se instala.
- `install.sh`: el instalador.
- `ejemplos/`: formas de trabajar opcionales (p. ej. repartir tarjetas entre modelos). Se copian a mano al
  `AGENTS.md` de un proyecto si se quieren.
- `.claude/`, `skills-lock.json`, `AGENTS.md`: el taller para desarrollar el planner (skills de diseño
  `antislop`). No se instalan.
