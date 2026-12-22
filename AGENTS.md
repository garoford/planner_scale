# planner_scale — taller

Aquí se desarrolla el planificador. El producto es **solo la carpeta `plan/`**: es lo que `install.sh` copia a
cada proyecto. Todo lo demás (skills, este archivo, `ejemplos/`, `pruebas/`) es del taller y nunca entra en `plan/`.

## Reglas
- `plan/` debe seguir funcionando sola: sin dependencias, sin build, sin rutas fuera de ella.
- `plan/AGENTS.md` es lo que lee el agente del proyecto donde se instala: genérico, sin nombres de modelos,
  herramientas ni forma de trabajar de un equipo concreto. Eso va en `ejemplos/`.
- **Antes de hacer `commit` y `push` (regla obligatoria para cualquier agente que dé soporte a Planner):**
  - `plan/data/plan.json` debe subirse **completamente vacío** (es la plantilla: `project: ""`, `areas: []`, `phases: []`, `cards: []`, `decisions: []`, `flows: []`, `plans: [{ "id": "plan-1", "name": "Plan 1" }]`). Comprueba con `node plan/cli.js validar` que reporte `0 tarjetas, 0 flujos, 0 decisiones`; si tiene datos de prueba, límpialo antes de hacer commit.
  - No incluyas en el commit archivos locales ni datos de prueba dentro de `plan/data/` (`chats.json`, `runners.json`, `board.jsonl`, `debug.jsonl`, `historial.jsonl`, `swarm.json`, `files/`, `chat-files/`, `logs/`, `.worktrees/`). En los proyectos instalados `historial.jsonl` sí se sube (es del equipo); aquí, en el taller, son datos de prueba.
  - Como último filtro de seguridad, `install.sh` nunca copia `plan/data/` del origen y siempre genera un `plan/data/plan.json` limpio y vacío en instalaciones nuevas (conservando el existente solo al actualizar un proyecto que ya tiene plan).
- No metas skills, configuraciones de agentes ni archivos del taller dentro de `plan/`.

## Diseño
Skills del taller (`.claude/skills`, fijadas en `skills-lock.json`; `npx skills update -p` para actualizarlas):
- `antislop` + `antislop-ui`: dirección visual y filtro contra la UI genérica de IA. Cárgalo en cualquier cambio de
  interfaz.
- `antislop-copywriting`: textos de la página (botones, vacíos, avisos, ayuda).
- `antislop-human`: accesibilidad (contraste, teclado, foco, lectores de pantalla).
- `web-design-guidelines` (Vercel): revisión de usabilidad e interacción. Pásala sobre `plan/index.html`
  antes de dar por terminado un cambio de UX.

Orden para un cambio de UX: entender la tarea del usuario → diseñar con `antislop` + `antislop-ui` →
revisar con `web-design-guidelines` y `antislop-human`.

## Probar
- Página: `node plan/server.js` → http://localhost:5171
- Plan: `node plan/cli.js validar`
- Orquestación: `node --test pruebas/*.test.js` (CLI de mentira, sin gastar cuota; ~90 s). Córrelas antes de subir
  cambios en `swarm.js`, `runners.js`, `store.js` o `cli.js` (`modelos.test.js` cubre inventario y ranking; `chat.test.js`, la cola y la edición de mensajes: córrela si cambias `chat.js` o `translator.js`), y añade una prueba por cada fallo que arregles.
- Instalador desde este repo, sin GitHub: `PLANNER_SRC=$PWD sh install.sh` dentro de una carpeta vacía de prueba.
