# plan/ — planificador del proyecto

Tablero, roadmap, decisiones y flujos del proyecto. Aquí no va código del producto. Los comandos se ejecutan
desde la raíz del proyecto.

## Archivos
- `data/plan.json`: el plan. Cámbialo con la CLI; a mano solo lo que la CLI no cubre (ver abajo).
- `data/files/`: adjuntos de las tarjetas.
- `data/runners.json`: inventario local de CLIs, modelos y cuotas (ignorado por git).
- `data/board.jsonl`: muro append-only de contratos, hallazgos y holds entre agentes.
- `data/debug.jsonl`: log automático de tiempos, locks y errores de cada comando/agente (ignorado por git).
- `cli.js`: lee y cambia el plan con lock atómico, valida cada cambio.
- `runners.js` + `swarm.js`: barrido de CLIs y ejecución paralela en git worktrees.
- `server.js` + `index.html`: la página, `node plan/server.js` → http://localhost:5171 (`PORT` para cambiarlo).
  Se actualiza sola cuando cambia `plan.json` o el estado de Orquestación.
- `vendor/mermaid.min.js` y `vendor/gsap/` (animaciones de la página): no los toques.

## CLI (`node plan/cli.js …`)
- Sin argumentos: resumen de todo. Úsalo en vez de leer el JSON. `--plan <id>`: solo el tablero de ese plan.
- `ver <id>`: detalle. Ids: `c` tarjeta, `d` decisión, `fl` flujo.
- `nueva "título" --col <col> [--plan <id>] [--area <id>] [--fase <id>] [--prio alta|media|baja] [--tier alto|medio|bajo] [--effort bajo|medio|alto|max] [--modelos cli:modelo,…] [--deps c1,c2] [--scope ruta1,ruta2] [--nota "…"] [--flujo <id>]`
- `mover <id> <col>` · `check <id> <n|texto> [off]` · `paso <id> "texto"` · `nota <id> "texto"` · `set <id> <campo> "valor"`
- `decidir "decisión" [--por "motivo"] [--area <id>] [--ref <enlace|ruta>] [--tarjeta <id>]`
- `plan "Nombre"`: crea un plan.
- `adjuntar <id> "ruta" […]`: png, jpg, gif, webp, avif o PDF. `limpiar`: borra adjuntos huérfanos.
- `validar`: después de editar el JSON a mano.
- Orquestación y runners:
  - `orquestacion "Nombre" [cli:modelo] [--plan id] [--max N] [--test "cmd"] [--resumen "…"]`: crea un grupo de orquestación independiente con su compositor, paralelismo propuesto y resumen de confirmación.
  - `runners [--raw] [--grupo id]`: muestra los niveles (`alto`, `medio`, `bajo`) en orden de prioridad, puntajes, cuotas y CLIs sin clasificar; con `--raw` muestra el inventario bruto completo.
  - `scan`: vuelve a barrer CLIs y modelos de la máquina (no clasifica niveles).
  - `rank [--grupo id] [--alto-pct 80] [--medio-pct 50]`: clasifica y ordena los modelos de los CLIs autenticados según el Intelligence Index de `artificialanalysis.ai/leaderboards/models`.
  - `quota [--min <pct>]`: consulta uso/cuota real de cada CLI y marca el umbral mínimo (por defecto 15%).
  - `classify '{"alto":[…],"medio":[…],"bajo":[…]}' [--grupo id]`: sobrescribe manualmente los niveles y su orden de prioridad.
  - `tier <alto|medio|bajo> [--add] [--grupo id] <cli:modelo> […]`: asigna o añade modelos a un nivel en orden de prioridad (`clear` lo vacía).
  - `cooldown <cli:modelo> [min]` · `ready <cli:modelo>`: pausa o reactiva un runner.
  - `board [--limit N] [--grupo id]` · `post <info|contract|discovery|hold|unhold|error> "msg" [--tarjeta cN] [--grupo id]`
  - `hold [cN] "motivo" [--grupo id]` · `unhold [cN] [--grupo id]`: detiene o libera una tarjeta o todo el grupo.
  - `swarm [--grupo id] [--plan <id>] [--max N] [--min-quota 15] [--test "cmd"] [--dry-run] [--foreground]`: lanza la ejecución paralela multi-CLI en segundo plano y vuelve enseguida; sigue sola aunque quien la lanzó termine. Registro en `plan/data/logs/<grupo>/swarm.out`. `--foreground` la deja atada a la terminal.
  - `debug [--stats] [--errores] [--tarjeta cN] [--grupo id] [--limit N] [--limpiar]`: tiempos, cuellos de botella y errores.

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

## Orquestación en paralelo (multi-CLI por grupos)
- **Grupos independientes:** cada grupo de orquestación tiene su propio compositor, niveles (`alto`/`medio`/`bajo`), configuración de ejecución, pausas, tablero y registro. Usa `--grupo <id>` (o la variable `PLANNER_HIVE` que reciben automáticamente el compositor y sus intérpretes).
- **No te limites a tu propio CLI:** al orquestar un plan, aprovecha **todos** los CLIs con autenticación activa que aparecen en `plan/data/runners.json` ejecutando `node plan/cli.js swarm` (en vez de lanzar solo subagentes de tu propia sesión).
- **Clasificación por ranking (Artificial Analysis):**
  1. Ejecuta `node plan/cli.js rank` (con `--grupo <id>` si aplica) para clasificar y ordenar automáticamente los modelos autenticados según el Intelligence Index de `artificialanalysis.ai/leaderboards/models` (`alto` ≥80% del líder, `medio` 50–80%, `bajo` <50%; ante empate de puntaje prioriza el CLI nativo del proveedor). Los modelos sin puntaje en el ranking se omiten y pueden añadirse a mano con `tier` o `classify`.
  2. El orden dentro de cada nivel (`#1`, `#2`, `#3`…) es estricto: la orquestación envía las tareas al modelo mejor posicionado con cuota suficiente en ese nivel y solo salta al siguiente dentro del mismo nivel cuando se agota su cuota o entra en cooldown.
- **Revisión de cuotas antes de asignar:** ejecuta `node plan/cli.js quota` antes de lanzar la orquestación. Los modelos sin cuota o debajo del umbral mínimo (por defecto 15%) se omiten automáticamente y se pasa al siguiente en el ranking del mismo nivel. Mientras corre `swarm`, la cuota de cada CLI se vuelve a consultar sola (cada minuto; Claude cada 5 min, porque su consulta gasta una llamada mínima a haiku) y el muro avisa cuando un CLI se agota o se recupera.
- **Configuración eficiente por tarjeta:** al dejar tarjetas en `listo`, define:
  - `--tier alto|medio|bajo`: `alto` para arquitectura, contratos, seguridad y primer ejemplo de cada patrón; `medio` para módulos que siguen un patrón ya hecho; `bajo` para tareas mecánicas.
  - `--effort bajo|medio|alto|max`: ajusta el nivel de razonamiento del modelo según la dificultad real de esa tarjeta (p. ej., un modelo de tier `alto` en una tarea directa puede ir con `--effort bajo` o `medio`; un problema complejo o de concurrencia con `--effort alto` o `max`).
  - `--deps c1,c2`: tarjetas previas obligatorias.
  - `--scope ruta1,ruta2`: archivos o carpetas que la tarjeta posee en exclusiva (Single Owner). Dos tarjetas con `scope` solapado no corren a la vez; las disjuntas corren en paralelo en git worktrees aislados y un integrador único las fusiona una por una.
- **Reparto entre modelos:** dentro del nivel de la tarjeta, entre los modelos a menos de un 10% del mejor con cuota, la orquestación elige el del CLI con menos intérpretes corriendo (si empatan, el de más cuota), para repartir la carga entre cuentas. Si el nivel de la tarjeta no tiene modelos con cuota, sube al nivel superior; nunca baja.
- **Modelos por tarjeta (opcional):** `--modelos cli:modelo,cli:modelo` en `nueva` o `set <id> modelos "…"` fija, en orden de preferencia, qué modelos deben hacer esa tarjeta. Se usa el primero con cuota; si ninguno tiene, vuelve al reparto por nivel. Úsalo cuando la tarea lo justifique (un modelo rápido para algo mecánico, el mejor para un contrato difícil); si no, déjalo vacío.
- **Variantes de razonamiento:** si un CLI expone el mismo modelo con el razonamiento en el nombre (`…-low`, `…-high`), el ranking lo cuenta como un solo modelo y el `--effort` de la tarjeta elige la variante.
- **Relevo en caliente por cuota (mismo tier):** si un agente se queda sin tokens/cuota a mitad de una tarjeta, el orquestador guarda su avance parcial en el worktree, pone ese runner en cooldown y cede automáticamente la misma tarjeta al siguiente CLI con cuota **dentro del mismo tier** (`alto` → otro `alto`, `medio` → otro `medio`, `bajo` → otro `bajo`).
- **El compositor no espera a la ejecución:** tras lanzar `swarm` termina su turno. Cuando la ejecución acaba, el planner le escribe en su chat un resumen (integraciones, pausas, errores, CLIs sin cuota) para que revise y responda al usuario. No uses `sleep` ni consultes en bucle.
- **Relevo del compositor por cuota:** si el compositor se queda sin cuota a mitad de un turno, el planner pasa la conversación al siguiente modelo con cuota (nivel `alto`, luego `medio`) con el historial reciente y lo que alcanzó a responder, y sigue (máximo 3 relevos seguidos).
- **Bloqueos y contratos:** si falta una decisión o hay un bloqueo, usa `hold <id> "motivo"` y detente sin improvisar; publica contratos o hallazgos útiles para las siguientes olas con `post contract "…" --tarjeta <id>`.

## Esquema de plan.json
```
project, guide[texto]
columns[{id,name}]          las 5 de arriba no se borran
phases[{id,name,goal}]
areas[{id,name,hue}]
plans[{id,name}]
cards[{id,col,plan,phase,area,priority,tier?,effort?,models?,depends?,scope?,lease?,title,notes,checklist[{t,done}],files[{file,name,added}]}]
decisions[{id,text,why,area,ref,date}]
flows[{id,title,area,description,source,updated,cards[cardId]}]
```
