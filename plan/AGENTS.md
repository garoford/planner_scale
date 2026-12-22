# plan/ — planificador del proyecto

Tablero, roadmap, decisiones y flujos del proyecto. Aquí no va código del producto. Los comandos se ejecutan
desde la raíz del proyecto.

## Archivos
- `data/plan.json`: el plan. Cámbialo con la CLI; a mano solo lo que la CLI no cubre (ver abajo).
- `data/files/`: adjuntos de las tarjetas.
- `data/runners.json`: inventario local de CLIs, modelos y cuotas (ignorado por git).
- `data/board.jsonl`: muro append-only de contratos, hallazgos y holds entre agentes.
- `data/historial.jsonl`: historial append-only de los cambios de archivos hechos desde General (sin
  orquestación). El planner lo escribe solo al terminar cada turno que cambió archivos (necesita git); se sube
  al repo para que lo vea el equipo. No lo edites a mano; `node plan/cli.js historial` lo lista.
- `data/debug.jsonl`: log automático de tiempos, locks y errores de cada comando/agente (ignorado por git).
- `cli.js`: lee y cambia el plan con lock atómico, valida cada cambio.
- `runners.js` + `swarm.js`: barrido de CLIs y ejecución paralela en git worktrees.
- `server.js` + `index.html`: la página, `node plan/server.js` → http://localhost:5171 (`PORT` para cambiarlo).
  Se actualiza sola cuando cambia `plan.json` o el estado de Orquestación.
- `vendor/mermaid.min.js` y `vendor/gsap/` (animaciones de la página): no los toques.

## CLI (`node plan/cli.js …`)
- Sin argumentos: resumen de todo. Úsalo en vez de leer el JSON. `--plan <id>`: solo el tablero de ese plan.
- `ver <id>`: detalle. Ids: `c` tarjeta, `d` decisión, `fl` flujo.
- `nueva "título" --col <col> [--plan <id>] [--area <id>] [--fase <id>] [--prio alta|media|baja] [--tier alto|medio|bajo] [--effort bajo|medio|alto|max] [--minutos N] [--modelos cli:modelo,…] [--deps c1,c2] [--scope ruta1,ruta2] [--nota "…"] [--flujo <id>]`
- `mover <id> <col>` · `check <id> <n|texto> [off]` · `paso <id> "texto"` · `nota <id> "texto"` · `set <id> <campo> "valor"`
- `ampliar <id> <ruta> […] --por "motivo"`: un intérprete en marcha pide un archivo fuera de su scope.
- `decidir "decisión" [--por "motivo"] [--area <id>] [--ref <enlace|ruta>] [--tarjeta <id>]`
- `plan "Nombre"`: crea un plan.
- `adjuntar <id> "ruta" […]`: png, jpg, gif, webp, avif o PDF. `limpiar`: borra adjuntos huérfanos.
- `validar`: después de editar el JSON a mano.
- `historial [--limit N] [--buscar "texto"]`: qué cambió en los archivos en cada turno de General, el más reciente primero.
- Orquestación y runners:
  - `orquestacion "Nombre" [cli:modelo] [--plan id] [--max N] [--test "cmd"] [--resumen "…"]`: crea un grupo de orquestación independiente con su compositor, paralelismo propuesto y resumen de confirmación.
  - `runners [--raw] [--grupo id]`: muestra los niveles (`alto`, `medio`, `bajo`) en orden de prioridad, puntajes, cuotas y CLIs sin clasificar; con `--raw` muestra el inventario bruto completo.
  - `scan`: vuelve a barrer CLIs y modelos de la máquina (no clasifica niveles). Si un CLI usa alias sin versión, se muestra al lado la versión a la que apuntan hoy; un alias sigue siempre a la más nueva y la versión anterior sale aparte con su nombre completo.
  - `rank [--grupo id] [--alto-pct N] [--medio-pct N]`: clasifica y ordena los modelos de los CLIs autenticados según el Intelligence Index de `artificialanalysis.ai/leaderboards/models` (por cortes naturales del pool; con los porcentajes, por % del líder).
  - `quota [--min <pct>]`: consulta uso/cuota real de cada CLI y marca el umbral mínimo (por defecto 15%).
  - `classify '{"alto":[…],"medio":[…],"bajo":[…]}' [--grupo id]`: sobrescribe manualmente los niveles y su orden de prioridad.
  - `tier <alto|medio|bajo> [--add] [--grupo id] <cli:modelo> […]`: asigna o añade modelos a un nivel en orden de prioridad (`clear` lo vacía).
  - `cooldown <cli:modelo> [min]` · `ready <cli:modelo>`: pausa o reactiva un runner.
  - `board [--limit N] [--grupo id]` · `post <info|contract|discovery|hold|unhold|error> "msg" [--tarjeta cN] [--grupo id]`
  - `hold [cN] "motivo" [--espera ruta1,ruta2] [--grupo id]` · `unhold [cN] [--grupo id]`: detiene o libera una tarjeta o todo el grupo.
  - `relevo ["cli:modelo,cli:modelo"] [--grupo id]`: decide quién releva al compositor si se queda sin cuota (sin argumentos, muestra el actual).
  - `swarm [--grupo id] [--plan <id>] [--max N] [--min-quota 15] [--test "cmd"] [--dry-run] [--foreground]`: lanza la ejecución paralela multi-CLI en segundo plano y vuelve enseguida; sigue sola aunque quien la lanzó termine. Registro en `plan/data/logs/<grupo>/swarm.out`. `--foreground` la deja atada a la terminal. `--dry-run` dice también el **paralelo útil**: cuántas tarjetas pueden ir a la vez según sus dependencias, con tope en lo que dan los CLIs del grupo; úsalo como `--max` (sin `--max`, `orquestacion` ya lo toma).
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
3. Crea áreas, fases, decisiones, tarjetas y los flujos de los recorridos principales.
4. Dile que lo vea con `node plan/server.js`.

## Al planificar
- Cambia el plan mientras hablas con el usuario: lo ve en vivo.
- Cada tarjeta de Listo se ejecuta sin más contexto: pasos en el checklist; en las notas, archivos afectados y
  cuándo está terminada.
- Capturas o PDF del usuario: `adjuntar` a su tarjeta y di en las notas qué mirar.
- Flujos: no esperes a que te los pidan. Cuando la conversación defina un recorrido (pasos de un usuario,
  un proceso del negocio, estados de algo como un pedido o una cotización, cómo se relacionan los datos),
  crea su flujo; si ya existe, actualízalo. Uno por recorrido, no uno por tarjeta. Vale también cuando el
  plan es copiar o migrar otro sistema: sus recorridos se dibujan aquí igual.
- Formato: en `flows`, `source` en Mermaid (`flowchart LR|TD`, `sequenceDiagram`, `stateDiagram-v2`,
  `erDiagram`…), nodos cortos. Pon en `cards` del flujo los ids de las tarjetas que lo construyen; si falta
  trabajo, crea sus tarjetas.
- Al cerrar una sesión de planificación, repasa: si hay recorridos sin flujo, créalos.

## Al ejecutar una tarjeta
1. `mover <id> curso`; `ver <id>` da las rutas de sus adjuntos.
2. Haz el trabajo y marca cada paso con `check`.
3. `nota <id> "qué se hizo y dónde"` y `mover <id> hecho`.

Trabajo nuevo: `nueva`, no lo hagas sin registrar. Dudas: `nota <id> "Duda: …"` y pregunta.

## Orquestación en paralelo (multi-CLI por grupos)
- **Grupos independientes:** cada grupo de orquestación tiene su propio compositor, niveles (`alto`/`medio`/`bajo`), configuración de ejecución, pausas, tablero y registro. Usa `--grupo <id>` (o la variable `PLANNER_HIVE` que reciben automáticamente el compositor y sus intérpretes).
- **No te limites a tu propio CLI:** al orquestar un plan, aprovecha **todos** los CLIs con autenticación activa que aparecen en `plan/data/runners.json` ejecutando `node plan/cli.js swarm` (en vez de lanzar solo subagentes de tu propia sesión).
- **Clasificación por ranking (Artificial Analysis):**
  1. Ejecuta `node plan/cli.js rank` (con `--grupo <id>` si aplica) para clasificar y ordenar automáticamente los modelos autenticados según el Intelligence Index de `artificialanalysis.ai/leaderboards/models`. Los niveles salen de los cortes naturales entre los puntajes de los modelos disponibles (donde están los huecos reales), así que se adaptan al pool: con pocos modelos, cada nivel recibe el suyo. El grupo de arriba es `alto`, el de abajo `bajo` y los intermedios `medio`; ante empate de puntaje prioriza el CLI nativo del proveedor. `--alto-pct 80 --medio-pct 50` usa en cambio porcentajes del líder. Una versión que el ranking ya retiró conserva su último puntaje conocido. Los modelos sin puntaje se omiten y pueden añadirse a mano con `tier` o `classify`. Vuelve a ejecutar `rank` cuando salga una versión nueva.
  2. El orden dentro de cada nivel (`#1`, `#2`, `#3`…) es estricto: la orquestación envía las tareas al modelo mejor posicionado con cuota suficiente en ese nivel y solo salta al siguiente dentro del mismo nivel cuando se agota su cuota o entra en cooldown.
- **Revisión de cuotas antes de asignar:** ejecuta `node plan/cli.js quota` antes de lanzar la orquestación. Los modelos sin cuota o debajo del umbral mínimo (por defecto 15%) se omiten automáticamente y se pasa al siguiente en el ranking del mismo nivel. Mientras corre `swarm`, la cuota de cada CLI se vuelve a consultar sola (cada minuto; Claude y grok cada 5 min: la de Claude gasta una llamada mínima a haiku y la de grok es mensual; si la consulta de un CLI falla seguido, se espacia hasta 10 min) y el muro avisa cuando un CLI se agota o se recupera.
- **Contratos primero:** antes de una ola, saca a tarjetas propias, pequeñas, de nivel `alto` y sin otras dependencias lo que varias tarjetas van a tocar (esquema de datos, tipos compartidos, registro de rutas u OpenAPI, historial, eventos, arranque de servicios), y haz que las demás dependan de ellas. Parte las tarjetas que mezclen un contrato compartido con mucho trabajo propio. Así ningún intérprete arranca para pausar al minuto.
- **Parte para paralelizar, no por partir:** cada tarjeta cuesta un intérprete que lee el repo desde cero y una
  integración. Divide donde el trabajo puede ir a la vez; lo que es una secuencia (cada paso necesita el anterior)
  va en una tarjeta con un paso de checklist por etapa. Si igual quedan cadenas, la orquestación las junta sola en
  **tramos**: cuando la única tarjeta pendiente que depende de otra solo espera por ella, las hace el mismo
  intérprete seguidas, en el mismo worktree, y se integran juntas (hasta 4 por tramo; `PLANNER_TRAMO_MAX` lo
  cambia, `1` lo desactiva). Cada tarjeta del tramo pasa a Hecho según su propio checklist.
- **Tiempo límite:** el de `swarm --timeout` (15 min por defecto) se multiplica por 1,5 en nivel `alto` y por 1,5 o 2 con razonamiento `alto` o `max` (como mucho, el triple). Si al llegar al límite el intérprete sigue avanzando (salida, pasos marcados, notas o archivos cambiados en los últimos 5 min), recibe una sola prórroga de la mitad del tiempo. Si no, o al acabar la prórroga, su avance se guarda y otro modelo (preferiblemente de otro CLI) sigue desde ahí; si una tarjeta llega al límite dos veces, divídela. El intérprete sabe su hora de corte y la CLI se la recuerda al final; si no va a terminar, deja una nota «Relevo: <qué falta y por dónde seguir>» y termina: otro modelo sigue con su avance sin esperar al corte. Una tarjeta que tarda por naturaleza (deploys, migraciones de servidores, esperas, validaciones que corren la suite completa o regresiones) lleva su propio límite: `--minutos N` en `nueva` o `set <id> minutos N` (hasta 240), y un paso de checklist por etapa. Lo que un intérprete hace fuera de su worktree (servidores, otros repos) no queda en su rama: lo deja en notas «Avance: …» para que el relevo siga desde ahí.
- **Configuración eficiente por tarjeta:** al dejar tarjetas en `listo`, define:
  - `--tier alto|medio|bajo`: `alto` para arquitectura, contratos, seguridad y primer ejemplo de cada patrón; `medio` para módulos que siguen un patrón ya hecho; `bajo` para tareas mecánicas.
  - `--effort bajo|medio|alto|max`: ajusta el nivel de razonamiento del modelo según la dificultad real de esa tarjeta (p. ej., un modelo de tier `alto` en una tarea directa puede ir con `--effort bajo` o `medio`; un problema complejo o de concurrencia con `--effort alto` o `max`).
  - `--deps c1,c2`: tarjetas previas obligatorias.
  - `--scope ruta1,ruta2`: archivos o carpetas que la tarjeta posee en exclusiva (Single Owner). Dos tarjetas con `scope` solapado no corren a la vez; las disjuntas corren en paralelo en git worktrees aislados y un integrador único las fusiona una por una. La prueba de `--test` corre primero en el worktree de cada tarjeta, en paralelo; en la cola solo se repite si la rama base cambió desde que la tarjeta empezó, y mientras una tarjeta espera su turno su puesto queda libre para otra. Cada prueba recibe los puertos de su intérprete en `PLANNER_PORT_BASE`; si falla mientras corrían otras, se repite a solas antes de darla por mala, y se corta a los 10 min (`PLANNER_TEST_TIMEOUT_MIN` lo cambia).
    Si la raíz del proyecto no es un repo git pero agrupa varios (un workspace con un repo por carpeta), el scope
    decide dónde trabaja cada tarjeta: recibe un worktree de cada repo que toca, en la misma ruta relativa, y al
    terminar se integra en la rama actual de cada uno. Una tarjeta sin scope, o con rutas fuera de todo repo,
    trabaja directamente en la carpeta y sin commit. En un workspace así, dale a cada tarjeta un scope dentro de
    sus repos.
    Cada worktree recibe las dependencias instaladas del repo principal (`node_modules` enlazado, `vendor` y
    `.env` copiados, fuera de git), así el intérprete prueba sin reinstalar.
- **Reparto entre modelos:** dentro del nivel de la tarjeta, entre los modelos a menos de un 10% del mejor con cuota, la orquestación elige el del CLI con menos intérpretes corriendo (si empatan, el de más cuota), para repartir la carga entre cuentas, y no pone más de 3 intérpretes a la vez en un mismo CLI (`PLANNER_MAX_PER_CLI` para cambiarlo). Si su nivel no tiene un modelo así, prueba en los niveles superiores (nunca baja) y, si tampoco, cualquier modelo de su nivel; solo si nada cumple pasa del tope, para no dejar la tarjeta esperando.
- **Cuotas con grupos de modelos:** algunos CLIs miden la cuota por grupo y no por ventana de 5 h (por ejemplo, un límite mensual para sus modelos propios y otro para los de terceros). Si el CLI solo informa uno, el otro se aprende del primer error de límite: todo ese grupo queda sin cuota hasta su reinicio y la orquestación deja de probar sus modelos uno por uno. Como la cuenta es la misma, ese dato vale para todos los proyectos del usuario en esta máquina (`~/.cache/planner_scale/cuotas.json`), igual que reactivarlo.
- **Margen para tareas largas:** las tarjetas de nivel `alto` o con razonamiento `alto`/`max` evitan los modelos con menos de un 30% en su ventana de 5 h, para no cortarse a la mitad; si ninguno tiene ese margen, usan el umbral normal.
- **Modelos por tarjeta (opcional):** `--modelos cli:modelo,cli:modelo` en `nueva` o `set <id> modelos "…"` fija, en orden de preferencia, qué modelos deben hacer esa tarjeta. Se usa el primero con cuota; si ninguno tiene, vuelve al reparto por nivel. La lista es también el orden de relevo: si el que trabaja se queda sin cuota o llega al tiempo límite, sigue al instante el siguiente con el avance guardado. Sin lista, el relevo prueba primero el mismo modelo por otro CLI (otra cuenta) y luego otro cercano del nivel. Úsalo cuando la tarea lo justifique (un modelo rápido para algo mecánico, el mejor para un contrato difícil); si no, déjalo vacío.
- **Variantes de razonamiento:** si un CLI expone el mismo modelo con el razonamiento en el nombre (`…-low`, `…-high`), el ranking lo cuenta como un solo modelo y el `--effort` de la tarjeta elige la variante.
- **Relevo en caliente por cuota (mismo tier):** si un agente se queda sin tokens/cuota a mitad de una tarjeta, el orquestador guarda su avance parcial en el worktree, pone ese runner en cooldown y cede automáticamente la misma tarjeta al siguiente CLI con cuota **dentro del mismo tier** (`alto` → otro `alto`, `medio` → otro `medio`, `bajo` → otro `bajo`).
- **El compositor no espera a la ejecución:** tras lanzar `swarm` termina su turno. Cuando la ejecución acaba, el planner le escribe en su chat un resumen (integraciones, pausas, errores, CLIs sin cuota) para que revise y responda al usuario. No uses `sleep` ni consultes en bucle. Si el usuario ya aprobó esas tarjetas y nada espera una decisión suya, el compositor corrige lo que falte y relanza en el mismo turno, sin volver a pedir confirmación.
- **Relevo del compositor por cuota:** si el compositor se queda sin cuota a mitad de un turno, el planner pasa la conversación al instante a otro modelo, con el historial reciente y lo que alcanzó a responder, y sigue (máximo 3 relevos seguidos). El compositor decide de antemano quién lo releva con `relevo "cli:modelo,…" [--grupo id]` (sin argumentos muestra el actual); si no lo decidió o nadie de su lista tiene cuota, sigue su mismo modelo por otro CLI y luego el mejor del nivel `alto` o `medio`.
- **Hecho = todos los pasos marcados:** el intérprete marca cada paso con `check` al terminarlo y deja `nota` con el motivo de los que no pudo hacer. Al integrar, si quedan pasos sin marcar, el código queda en la rama base pero la tarjeta vuelve a `listo` en pausa y el compositor decide (marcarlos, crear otra tarjeta o pasarla a `hecho`).
- **Pausas de intérpretes:** cuando un intérprete pausa su tarjeta con `hold`, el compositor recibe el aviso en su chat al momento (agrupado si hay varias seguidas) para resolver el bloqueo; la ejecución en curso retoma sola las tarjetas que se liberen con `unhold`. El avance queda en la rama `plan/<id>`: al retomarla, en esta ejecución o en otra, se pone al día con la rama base y sigue desde ahí. Para empezar de cero, borra antes esa rama. Lo mismo vale si se detiene la ejecución, si falla el CLI del intérprete (sigue otro modelo desde ahí) o si la orquestación muere de golpe: lo que quedó en el worktree se recupera al relanzar la tarjeta.
- **Archivos fuera del scope:** un intérprete en marcha pide archivos concretos con `ampliar <id> <ruta> […] --por "motivo"` (rutas desde la raíz). Se concede si ninguna otra tarjeta en curso los tiene, hasta 5 por intérprete; carpetas, comodines, `.env`, `plan/` y otros repos se rechazan y van por `hold`. Queda en las notas y en el muro. Si el archivo lo tiene otra tarjeta en curso, el intérprete avanza lo demás y pausa con `hold <id> "motivo" --espera <ruta>`: cuando esa otra tarjeta se integra, la orquestación añade el archivo a su scope, levanta la pausa y la tarjeta sigue con su avance. No hace falta `unhold` ni avisa al compositor; si la otra tarjeta no llega a integrarse, la pausa sale en el resumen final.
- **Puertos por intérprete:** cada intérprete recibe su propio rango de 100 puertos en `PLANNER_PORT_BASE` (desde 21000; `PLANNER_PORT_START` para cambiarlo) y debe levantar ahí lo que pruebe en local. Si el proyecto arranca servicios con puertos fijos, haz que lean esa variable.
- **Bloqueos y contratos:** si falta una decisión o hay un bloqueo, usa `hold <id> "motivo"` y detente sin improvisar; publica contratos o hallazgos útiles para las siguientes olas con `post contract "…" --tarjeta <id>`.

## Esquema de plan.json
```
project, guide[texto]
columns[{id,name}]          las 5 de arriba no se borran
phases[{id,name,goal}]
areas[{id,name,hue}]
plans[{id,name}]
cards[{id,col,plan,phase,area,priority,tier?,effort?,minutes?,models?,depends?,scope?,lease?,title,notes,checklist[{t,done}],files[{file,name,added}]}]
decisions[{id,text,why,area,ref,date}]
flows[{id,title,area,description,source,updated,cards[cardId]}]
```
