# plan/ — planificador del proyecto

Tablero, roadmap, decisiones y flujos del proyecto. Aquí no va código del producto. Los comandos se ejecutan
desde la raíz del proyecto.

## Archivos
- `data/plan.json`: el plan. Cámbialo con la CLI; a mano solo lo que la CLI no cubre (ver abajo).
- `data/files/`: adjuntos de las tarjetas.
- `cli.js`: lee y cambia el plan, valida cada cambio.
- `server.js` + `index.html`: la página, `node plan/server.js` → http://localhost:5171 (`PORT` para cambiarlo).
  Se actualiza sola cuando cambia `plan.json`.
- `vendor/mermaid.min.js`: no lo toques.

## CLI (`node plan/cli.js …`)
- Sin argumentos: resumen de todo. Úsalo en vez de leer el JSON. `--plan <id>`: solo el tablero de ese plan.
- `ver <id>`: detalle. Ids: `c` tarjeta, `d` decisión, `fl` flujo.
- `nueva "título" --col <col> [--plan <id>] [--area <id>] [--fase <id>] [--prio alta|media|baja] [--nota "…"] [--flujo <id>]`
- `mover <id> <col>` · `check <id> <n|texto> [off]` · `paso <id> "texto"` · `nota <id> "texto"` · `set <id> <campo> "valor"`
- `decidir "decisión" [--por "motivo"] [--area <id>] [--ref <enlace|ruta>] [--tarjeta <id>]`
- `plan "Nombre"`: crea un plan.
- `adjuntar <id> "ruta" […]`: png, jpg, gif, webp, avif o PDF. `limpiar`: borra adjuntos huérfanos.
- `validar`: después de editar el JSON a mano.

Fases, áreas, flujos y el nombre del proyecto se editan en `plan.json`: escribe a un `.tmp`, haz rename y
ejecuta `validar`. Ids nuevos: siguiente número del prefijo. Fechas: `YYYY-MM-DD`.

## Reglas
- **Por definir** (`definir`) es solo lo que espera una decisión del usuario, y sus notas empiezan por
  «Falta decidir: …». Lo decidido va a **Listo para construir** (`listo`). No inventes decisiones.
- **Ideas** (`ideas`), **En curso** (`curso`) y **Hecho** (`hecho`) son lo que parecen. El orden de construcción
  lo da la fase, no la columna.
- **Toda tarjeta pertenece a un plan.** Un plan es un frente de trabajo con nombre; el proyecto empieza con
  «Plan 1» y el usuario pide otros. Con varios planes, `nueva` exige `--plan`; si no está claro cuál, pregunta.
- Roadmap, Decisiones y Flujos son de todo el proyecto, no de un plan.
- Área ≠ plan: el área es el tipo de trabajo (Web, API, Diseño).
- Decisiones: respétalas; si una tarea choca con una, pregunta. Cuando el usuario decida algo, `decidir`; si
  resuelve una tarjeta de Por definir, con `--tarjeta <id>` (pasa a Listo).

## Empezar desde cero
Si el resumen dice «Plan vacío»:
1. Si hay código, léelo. Pregunta al usuario qué quiere construir y para quién.
2. Pon nombre al proyecto y, si lo dice, a «Plan 1».
3. Crea áreas, fases, decisiones y tarjetas.
4. Dile que lo vea con `node plan/server.js`.

## Al planificar
- Cambia el plan mientras hablas con el usuario: lo ve en vivo.
- Cada tarjeta de Listo se ejecuta sin más contexto: pasos en el checklist; en las notas, archivos afectados y
  cuándo está terminada.
- Capturas o PDF del usuario: `adjuntar` a su tarjeta y di en las notas qué mirar.
- Flujos: en `flows`, `source` en Mermaid (`flowchart LR|TD`, `sequenceDiagram`, `stateDiagram-v2`,
  `erDiagram`…), nodos cortos. Si generan trabajo, crea las tarjetas y pon sus ids en `cards` del flujo.

## Al ejecutar una tarjeta
1. `mover <id> curso`; `ver <id>` da las rutas de sus adjuntos.
2. Haz el trabajo y marca cada paso con `check`.
3. `nota <id> "qué se hizo y dónde"` y `mover <id> hecho`.

Trabajo nuevo: `nueva`, no lo hagas sin registrar. Dudas: `nota <id> "Duda: …"` y pregunta.

## Esquema de plan.json
```
project, guide[texto]
columns[{id,name}]          las 5 de arriba no se borran
phases[{id,name,goal}]
areas[{id,name,hue}]
plans[{id,name}]
cards[{id,col,plan,phase,area,priority,title,notes,checklist[{t,done}],files[{file,name,added}]}]
decisions[{id,text,why,area,ref,date}]
flows[{id,title,area,description,source,updated,cards[cardId]}]
```
