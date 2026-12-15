<div align="center">

# Planner Scale

**Un tablero compartido entre tú y tus agentes de programación.**

[Instalación](#instalación) · [Vistas](#vistas) · [Agentes](#agentes) · [Remote Control](#remote-control) · [Terminal](#terminal)

</div>

![Tablero de reservas con doce tarjetas organizadas en cinco columnas y una conversación sobre el lanzamiento](docs/planner.png)

Planner vive en la carpeta `plan/` de tu proyecto. Puedes mover una tarjeta en el navegador, pedirle a un agente que la desarrolle y seguir el avance desde el mismo tablero. La interfaz y la terminal comparten `plan/data/plan.json`.

## Instalación

Necesitas **Node.js 18 o posterior**, `curl`, `tar` y una terminal compatible con `sh`. Ejecuta este comando desde la raíz del proyecto.

```sh
curl -fsSL https://raw.githubusercontent.com/garoford/planner_scale/main/install.sh | sh
```

El instalador copia Planner, detecta los agentes disponibles y arranca el servidor en segundo plano. Abre **la última URL que aparece en la terminal**. Si el puerto 5171 está ocupado, Planner busca el siguiente disponible.

```text
  Planner  /  estudio-norte

  1/5  Comprobar el entorno
  2/5  Obtener Planner
  3/5  Instalar en ./plan
  4/5  Configurar agentes
  5/5  Iniciar Planner

  Historial de este proyecto
  ● http://localhost:5171   En ejecución · PID 28461
  Registro en plan/data/logs/server.log
```

> [!TIP]
> Para volver a abrir Planner después de reiniciar el equipo, ejecuta `node plan/start.js`. Si ya está en marcha, verás su dirección sin iniciar otro proceso.

<details>
<summary><strong>Actualizar, elegir puerto o instalar sin iniciar el servidor</strong></summary>

Vuelve a ejecutar el comando de instalación para actualizar. Se conservan el plan, las conversaciones, los adjuntos y el historial. Si el servidor ya estaba activo, reinícialo para cargar los cambios de servidor.

También puedes elegir el puerto inicial al instalar.

```sh
curl -fsSL https://raw.githubusercontent.com/garoford/planner_scale/main/install.sh | PLANNER_PORT=5200 sh
```

| Variable | Efecto |
| --- | --- |
| `PLANNER_NO_START=1` | Instala sin iniciar el servidor. |
| `PLANNER_NO_SCAN=1` | Omite la detección de agentes. |
| `PLANNER_REF=main` | Elige la rama o etiqueta que se descarga. |
| `NO_COLOR=1` | Desactiva el color en la terminal. |

El instalador añade una referencia a `plan/AGENTS.md` en los archivos de instrucciones existentes (`AGENTS.md`, `CLAUDE.md` y `GEMINI.md`). Si no existe ninguno, crea los dos primeros.

</details>

## Vistas

| Vista | Qué puedes hacer |
| --- | --- |
| **Planes** | Separar frentes de trabajo, ordenar tarjetas por estado y filtrar por área. |
| **Roadmap** | Agrupar entregas por fases y consultar decisiones pendientes. |
| **Flujos** | Editar diagramas Mermaid y vincularlos a las tarjetas. |
| **Colmena** | Asignar modelos, supervisar ejecutores y revisar el registro de trabajo. |

## Agentes

En **General** puedes abrir conversaciones independientes para revisar ideas o modificar el plan. En **Orquestación** cada colmena reúne un cerebro y sus ejecutores.

Para repartir tareas, clasifica los modelos disponibles en los niveles alto, medio y bajo desde **Colmena**. Define dependencias y rutas exclusivas por tarjeta. Los ejecutores trabajan en copias aisladas de Git y comparten el registro de coordinación de `plan/data/board.jsonl`.

## Remote Control

Cuando Planner detecta Remote Control en la máquina, activa **RC Entornos locales**. Puedes apagarlo en **Configuración → Complementos**. Desde **Entornos locales** puedes consultar servicios, abrir enlaces y gestionar publicaciones y túneles.

Si abres Planner desde un subdominio de RC, el complemento usa la sesión de Remote Control del mismo navegador. Actualiza ambos proyectos para usar esta integración. Si la sesión caducó, abre RC, inicia sesión y vuelve a Planner. La lista se actualizará automáticamente.

En la propia máquina puedes entrar por `http://127.0.0.1:5171` con el puerto que indique el instalador.

> [!IMPORTANT]
> El inicio automático escucha en la interfaz local. Publicar Planner mediante un túnel puede exponer tu proyecto y sus agentes a terceros. La sesión de RC solo protege la gestión de entornos.

## Terminal

```sh
node plan/cli.js                              # Consultar el tablero
node plan/cli.js nueva "Revisar reservas" --col ideas
node plan/cli.js validar                      # Verificar el plan
node plan/start.js                            # Consultar la URL o arrancar Planner
```

El instalador muestra los tres arranques anteriores y el actual. El historial completo queda en `plan/data/logs/install.jsonl`. Para detener el proceso iniciado en segundo plano, usa `kill PID` con el número de ese arranque.

## Desarrollo

El producto está en [plan/](plan/). El [instalador](install.sh) copia esa carpeta al proyecto de destino. Los [ejemplos](ejemplos/) y las herramientas de diseño se quedan en este repositorio.

Puedes probar el instalador desde una copia local en una carpeta temporal.

```sh
repo="$PWD"
cd "$(mktemp -d)"
PLANNER_SRC="$repo" sh "$repo/install.sh"
```
