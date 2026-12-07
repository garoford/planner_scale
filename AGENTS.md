# planner_scale — taller

Aquí se desarrolla el planificador. El producto es **solo la carpeta `plan/`**: es lo que `install.sh` copia a
cada proyecto. Todo lo demás (skills, este archivo, `ejemplos/`) es del taller y nunca entra en `plan/`.

## Reglas
- `plan/` debe seguir funcionando sola: sin dependencias, sin build, sin rutas fuera de ella.
- `plan/AGENTS.md` es lo que lee el agente del proyecto donde se instala: genérico, sin nombres de modelos,
  herramientas ni forma de trabajar de un equipo concreto. Eso va en `ejemplos/`.
- `plan/data/plan.json` se publica vacío (es la plantilla). Para probar, usa una copia (ver abajo); no lo llenes.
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
- Instalador desde este repo, sin GitHub: `PLANNER_SRC=$PWD sh install.sh` dentro de una carpeta vacía de prueba.
