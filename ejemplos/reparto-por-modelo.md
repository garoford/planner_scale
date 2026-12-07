<!-- OPCIONAL. No forma parte del planner. Si quieres este reparto en un proyecto, copia esta sección al AGENTS.md/CLAUDE.md de ESE proyecto. -->

## Reparto por modelo (Opus orquesta, subagentes construyen)
Cada tarjeta lleva su modelo al inicio del título: `[Opus]`, `[Sonnet]` o `[Haiku]`. Al final de sus `notes`:
`Modelo: … · brief: …`. Así se ahorran tokens: el modelo caro solo donde un error se arrastra a todo.
- **[Opus] — orquestador (sesión principal de Claude Code)**: planifica con el usuario (tarjetas, fases, flujos, recursos)
  y hace él mismo lo estructural: contratos y esquema, arquitectura, seguridad/permisos, migraciones, núcleo de
  sistemas compartidos, sistema de diseño, deploy. Deja hecho el primer ejemplo de cada patrón que copiarán los demás.
- **[Sonnet] — subagente**: tareas que siguen un patrón ya hecho (módulos, rutas, pantallas). Copia el ejemplo, no diseña uno nuevo.
- **[Haiku] — subagente**: tareas mecánicas (borrar, mover, renombrar, limpiar configuraciones, datos de ejemplo).
  Solo los pasos de su tarjeta; antes de borrar, comprueba con `grep` que nada vivo lo use.
- Delegar: el orquestador lanza un subagente con el modelo de la tarjeta (herramienta Agent con `model`) y un prompt corto:
  «Ejecuta #cN. Lee `node plan/cli.js ver cN` y el brief indicado». Los subagentes arrancan sin contexto: el brief
  (`plan/briefs/*.md`, pocas líneas) es lo que evita que relean todo el repo.
- Ciclo de cada subagente: `mover cN curso` → código → `check` de cada paso → `nota cN "qué y dónde"` → `mover cN hecho`.
  Si algo no está claro o falta decidir, no improvisa: `nota cN "Duda: …"` y se detiene. Responde al orquestador en 3–5 líneas.
- El orquestador revisa el diff y el estado de la tarjeta antes de seguir. Commit/push solo si el usuario lo pide.
