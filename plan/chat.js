// Gestor de conversaciones de agentes (General y Orquestación).
// Usa translator.js para convertir cualquier CLI local a eventos normalizados en HTML.
// Sin dependencias externas: puro Node estándar.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { DATA_DIR, LOGS_DIR, normEffort, logDebug, readBoard, activeHolds, readSwarmState, deleteGroupBoard, clearDebug } = require("./store");
const runners = require("./runners");
const history = require("./history");
const { buildChatCommand, createStreamTranslator, stripAnsi } = require("./translator");

const CHATS_FILE = path.join(DATA_DIR, "chats.json");
const CHAT_FILES_DIR = path.join(DATA_DIR, "chat-files");
const REPO_ROOT = path.resolve(__dirname, "..");

const CHAT_FILE_TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", json: "application/json; charset=utf-8",
  js: "text/plain; charset=utf-8", mjs: "text/plain; charset=utf-8", cjs: "text/plain; charset=utf-8",
  ts: "text/plain; charset=utf-8", tsx: "text/plain; charset=utf-8", jsx: "text/plain; charset=utf-8",
  py: "text/plain; charset=utf-8", go: "text/plain; charset=utf-8", rs: "text/plain; charset=utf-8",
  sh: "text/plain; charset=utf-8", css: "text/plain; charset=utf-8", html: "text/plain; charset=utf-8",
  yml: "text/plain; charset=utf-8", yaml: "text/plain; charset=utf-8", toml: "text/plain; charset=utf-8",
  sql: "text/plain; charset=utf-8", csv: "text/plain; charset=utf-8", log: "text/plain; charset=utf-8",
};
const TEXT_EXTS = new Set(["txt", "md", "json", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "go", "rs", "sh", "css", "html", "yml", "yaml", "toml", "sql", "csv", "log"]);
const MAX_CHAT_FILE = 20 * 1024 * 1024;

const activeRuns = new Map(); // agentId -> { child, aborted }
// La sesión nativa de cada CLI vive en el HOME de esta máquina (~/.claude, ~/.grok…). chats.json viaja
// con git a otras PC y perfiles: allí esa sesión no existe, así que se marca dónde se creó.
const SESSION_HOST = `${os.hostname()}:${os.homedir()}`;
// Lo que dicen los CLIs al pedirles retomar una sesión que no tienen.
// Fallos del propio CLI, no del modelo ni de la cuota: su servicio local no respondió, la sesión se cayó
// o la API se cortó. Reintentar el mismo CLI suele repetir el fallo, así que el compositor pasa a otro.
const CLI_CRASH = /couldn'?t create session|session stopped unexpectedly|background service timed out|ECONNRESET|socket hang up|overloaded_error|\bis overloaded\b/i;
const RESUME_MISSING = /no message found with|no (?:conversation|session|thread|rollout)s? found|(?:session|conversation|thread)[^\n]{0,60}not found|could not find (?:the )?(?:session|conversation|thread)|unknown session/i;
// Historial que se le pasa a un CLI que empieza sin sesión (cambio de modelo, otra PC, relevo).
const HISTORY_BUDGET = 24000;
const HISTORY_PER_MSG = 2500;
const subscribers = new Map(); // agentId -> Set(fn)
const changeListeners = new Set();

function notifyChange() {
  for (const fn of changeListeners) { try { fn(); } catch {} }
}

function onChange(fn) {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

function subscribe(agentId, fn) {
  let set = subscribers.get(agentId);
  if (!set) { set = new Set(); subscribers.set(agentId, set); }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (!set.size) subscribers.delete(agentId);
  };
}

function emitEvent(agentId, ev) {
  const set = subscribers.get(agentId);
  if (!set) return;
  for (const fn of set) { try { fn(ev); } catch {} }
}

function defaultStore() {
  return { version: 1, agents: [] };
}

function normGroupConfig(cfg) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  const mp = Number(c.maxParallel);
  return {
    plan: String(c.plan || "").trim(),
    maxParallel: Number.isFinite(mp) && mp >= 1 ? Math.min(12, Math.round(mp)) : 3,
    testCmd: String(c.testCmd || "").trim().slice(0, 300),
    // Relevo del propio compositor, decidido por él de antemano (cli:modelo en orden).
    relay: Array.isArray(c.relay) ? c.relay.map((x) => String(x).trim()).filter((x) => /^[a-z0-9_-]+:[^\s,]+$/i.test(x)).slice(0, 6) : [],
  };
}

function readChats() {
  try {
    const d = JSON.parse(fs.readFileSync(CHATS_FILE, "utf8"));
    d.agents = Array.isArray(d.agents) ? d.agents : [];
    // Si el servidor reinició, ningún agente quedó corriendo en memoria
    for (const a of d.agents) {
      if (a.status === "running" && !activeRuns.has(a.id)) {
        a.status = "idle";
        if (a.queue?.length) a.queueHold ||= "restart";
      }
      // Las conversaciones de coordinación anteriores conservan su historial como grupos de orquestación.
      if (["orchestrator", "head"].includes(a.role)) a.role = "brain";
      a.role ||= "consult";
      if (a.role === "brain") {
        a.hiveId ||= hiveKey(a);
        a.config = normGroupConfig(a.config);
      }
      a.messages = Array.isArray(a.messages) ? a.messages : [];
    }
    return d;
  } catch {
    return defaultStore();
  }
}

function writeChats(d) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${CHATS_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
  fs.renameSync(tmp, CHATS_FILE);
  return d;
}

const roles = { consult: "Consulta", brain: "Orquestación" };
function hiveKey(a) {
  return a.id + "-" + (Date.parse(a.createdAt) || 0);
}
function checkRole(role) {
  if (!Object.hasOwn(roles, role)) throw new Error("Rol de agente desconocido.");
}

function hiveRunning(a) {
  const st = readSwarmState();
  return a.role === "brain" && st.running && st.hiveId === a.hiveId;
}

function pickDefaultCliModel(role) {
  const r = runners.readRunners();
  for (const tier of role === "consult" ? ["medio", "alto", "bajo"] : ["alto", "medio", "bajo"]) {
    // El compositor es uno solo y dirige toda la ejecución: el mejor del ranking con cuota y margen,
    // sin el reparto de carga entre CLIs que se usa para los intérpretes.
    const p = runners.pickRunner(tier, role === "brain" ? { spread: false, long: true } : {});
    if (p) return { cli: p.cli, model: p.model };
  }
  const c = (r.clis || []).find((x) => x.auth !== false) || (r.clis || [])[0];
  if (c) return { cli: c.id, model: c.defaultModel || (c.models || [])[0] || "default" };
  return { cli: "", model: "default" };
}

function nextAgentId(agents) {
  const max = agents.reduce((m, a) => {
    const n = /^a(\d+)$/.test(a.id) ? parseInt(a.id.slice(1), 10) : 0;
    return Math.max(m, n);
  }, 0);
  return "a" + (max + 1);
}

function addAgent(d, { name = "", role = "consult", cli = "", model = "", effort = "", config = null, initialMessage = "" } = {}) {
  checkRole(role);
  const def = pickDefaultCliModel(role);
  const id = nextAgentId(d.agents);
  const names = new Set(d.agents.map(a => a.name));
  let num = 1;
  while (names.has(roles[role] + " " + num)) num++;
  if (cli && role !== "consult") {
    const runner = runners.readRunners().clis.find(c => c.id === cli);
    if (!runner || (model && model !== "default" && !runner.models.includes(model)))
      throw new Error("El modelo solicitado no está disponible en Orquestación.");
  }
  const now = new Date().toISOString();
  const messages = [];
  const initText = String(initialMessage || "").trim();
  if (role === "brain" && initText) {
    messages.push({
      id: "m" + Date.now().toString(36) + "a",
      role: "assistant",
      ts: now,
      text: initText,
      thinking: "",
      tools: [],
      streaming: false,
    });
  }
  const agent = {
    id,
    name: String(name || "").trim().slice(0, 60) || roles[role] + " " + num,
    role,
    cli: cli || def.cli,
    model: model || (cli && cli !== def.cli ? "default" : def.model) || "default",
    effort: normEffort(effort) || "",
    cliSessionId: "",
    status: "idle",
    createdAt: now,
    updatedAt: now,
    messages,
  };
  if (role === "brain") {
    agent.hiveId = hiveKey(agent);
    agent.config = normGroupConfig(config);
    agent.noticeTs = now;
    runners.initGroupTiers(agent.hiveId);
  }
  d.agents.push(agent);
  return agent;
}

function createAgent(options) {
  const d = readChats();
  const agent = addAgent(d, options);
  writeChats(d);
  notifyChange();
  return agent;
}

function updateAgent(id, patch = {}) {
  const d = readChats();
  const a = d.agents.find((x) => x.id === id);
  if (!a) throw new Error(`Agente "${id}" no existe`);
  if (patch.role != null && patch.role !== a.role) {
    if (activeRuns.has(id)) throw new Error("Espera a que termine la respuesta para cambiar de rol.");
    checkRole(patch.role);
    if (hiveRunning(a)) throw new Error("Este grupo está ejecutando tarjetas.");
    if (patch.role === "brain") {
      a.hiveId ||= hiveKey(a);
      a.config = normGroupConfig(a.config);
      a.noticeTs ||= new Date().toISOString();
      runners.initGroupTiers(a.hiveId);
    }
    a.role = patch.role;
    a.cliSessionId = "";
  }
  if (patch.name != null && String(patch.name).trim()) a.name = String(patch.name).trim().slice(0, 60);
  if (patch.cli != null && patch.cli !== a.cli) { a.cli = String(patch.cli); a.cliSessionId = ""; }
  if (patch.model != null && patch.model !== a.model) { a.model = String(patch.model) || "default"; a.cliSessionId = ""; }
  if (patch.effort != null) {
    const ef = patch.effort ? normEffort(patch.effort) : "";
    if (patch.effort && !ef) throw new Error(`Nivel de razonamiento "${patch.effort}" inválido`);
    a.effort = ef || "";
  }
  if (patch.config != null && a.role === "brain") {
    a.config = normGroupConfig({ ...(a.config || {}), ...(patch.config || {}) });
  }
  a.updatedAt = new Date().toISOString();
  writeChats(d);
  notifyChange();
  return a;
}

function deleteAgent(id, { hiveId = "", item = "", cardId = "", createdAt = "" } = {}) {
  const d = readChats();
  const a = d.agents.find(x => x.id === id);
  if (!a || (createdAt && a.createdAt !== createdAt)) throw new Error("La conversación cambió. Actualiza el panel.");
  if (a.role === "brain") {
    if (hiveId !== a.hiveId || !/^a\d+-\d+$/.test(hiveId)) throw new Error("El grupo cambió. Actualiza el panel.");
    const dir = path.join(LOGS_DIR, hiveId);
    if (item === "executor") {
      if (!/^[\w-]+$/.test(cardId)) throw new Error("Tarjeta inválida.");
      const st = readSwarmState();
      if (st.running && st.hiveId === hiveId && st.workers?.[cardId]) throw new Error("Espera a que termine el intérprete.");
      fs.rmSync(path.join(dir, cardId + ".log"), { force: true });
      notifyChange();
      return;
    }
    if (activeRuns.has(id) || hiveRunning(a)) throw new Error("Detén la ejecución del grupo antes de borrar.");
    if (item === "brain") {
      a.messages = [];
      delete a.queue;
      delete a.queueHold;
      a.cliSessionId = "";
      a.status = "idle";
      a.updatedAt = new Date().toISOString();
    } else if (item === "hive") {
      if (fs.existsSync(dir)) {
        for (const file of fs.readdirSync(dir)) {
          if (/^[\w-]+\.log$/.test(file)) fs.unlinkSync(path.join(dir, file));
        }
      }
      runners.deleteGroupTiers(hiveId);
      deleteGroupBoard(hiveId);
      clearDebug({ hiveId });
      d.agents.splice(d.agents.indexOf(a), 1);
    } else throw new Error("Selecciona el chat o el grupo que quieres eliminar.");
  } else {
    if (item || hiveId) throw new Error("El chat ya no pertenece al grupo.");
    if (activeRuns.has(id)) throw new Error("Detén la respuesta antes de eliminar el chat.");
    d.agents.splice(d.agents.indexOf(a), 1);
  }
  writeChats(d);
  notifyChange();
}

function killTree(child, sig) {
  try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig); else child.kill(sig); }
  catch { try { child.kill(sig); } catch {} }
}

function stopTurn(id) {
  const run = activeRuns.get(id);
  if (!run) return false;
  run.aborted = true;
  killTree(run.child, "SIGTERM");
  setTimeout(() => {
    killTree(run.child, "SIGKILL");
    run.forceFinish?.();
  }, 3000);
  return true;
}

function buildPromptForAgent(agent, userText, files, agents, note = "") {
  const parts = [];
  // Sin sesión nativa (otro modelo, otra PC u otro perfil) pero con historial: se le pasa la
  // conversación, de la más reciente hacia atrás hasta llenar el presupuesto. Los turnos que fallaron
  // sin responder no aportan y se saltan.
  if (!agent.cliSessionId && agent.messages.length > 2) {
    const prev = agent.messages.slice(0, -2).filter((m) => String(m.text || "").trim() && !(m.role === "assistant" && m.error && !m.text));
    const picked = [];
    let used = 0;
    for (let i = prev.length - 1; i >= 0; i--) {
      const m = prev[i];
      const who = m.role === "system" ? "Planner" : m.role === "user" ? (m.from === "planner" ? "Planner" : "Usuario") : `Asistente${m.runner ? " (" + m.runner + ")" : ""}`;
      const t = String(m.text).trim();
      const line = `[${who}]: ${t.length > HISTORY_PER_MSG ? t.slice(0, HISTORY_PER_MSG) + " […]" : t}`;
      if (used + line.length > HISTORY_BUDGET && picked.length) break;
      picked.unshift(line);
      used += line.length;
    }
    if (picked.length) {
      parts.push(picked.length < prev.length
        ? `Historial de esta conversación (los últimos ${picked.length} de ${prev.length} mensajes; empiezas sin la sesión anterior del CLI, así que esto es lo que se habló):`
        : "Historial de esta conversación (empiezas sin la sesión anterior del CLI, así que esto es lo que se habló):");
      parts.push(...picked, "");
    }
  }
  if (!agent.cliSessionId) {
    parts.push("Trabajas dentro de este proyecto con planner_scale (lee plan/AGENTS.md o usa `node plan/cli.js` si necesitas ver o editar el plan).");
    parts.push("");
  }
  if (agent.role === "brain") {
    const st = readSwarmState();
    const workers = st.running && st.hiveId === agent.hiveId ? Object.values(st.workers || {}) : [];
    const cfg = normGroupConfig(agent.config);
    parts.push(`Eres el compositor del grupo de orquestación "${agent.name}". Planifica, asigna tareas por nivel y supervisa los cambios y pruebas de tus intérpretes.`,
      `Configuración actual del grupo: paralelo=${cfg.maxParallel}${cfg.plan ? `, plan=${cfg.plan}` : ""}${cfg.testCmd ? `, prueba="${cfg.testCmd}"` : ""}.`,
      `Regla de confirmación: antes de lanzar la ejecución paralela, informa claramente al usuario cuántos intérpretes paralelos (--max N) usarás y qué tarjetas/niveles ejecutará cada uno, y espera su confirmación. ` +
        "La confirmación vale para todo lo que el usuario aprobó (por ejemplo «hazlo todo» o «sigue con el plan»), no solo para la primera ola: si la ejecución se detiene por una pausa, un conflicto o un error y lo resuelves, relánzala tú mismo con la misma configuración para que siga con las tarjetas aprobadas, sin volver a preguntar. " +
        "Vuelve a pedir confirmación solo si cambias lo aprobado (otras tarjetas, más intérpretes, algo destructivo o irreversible que el usuario no vio) o si una pausa necesita una decisión suya.",
      `Cuando el usuario confirme, ejecuta: node plan/cli.js swarm --grupo ${agent.hiveId} --max ${cfg.maxParallel}${cfg.plan ? " --plan " + cfg.plan : ""}${cfg.testCmd ? ' --test "' + cfg.testCmd + '"' : ""} (ajusta --max o --card si el usuario pide cambios).`,
      "Ese comando deja la ejecución corriendo en segundo plano y vuelve enseguida. No la esperes (nada de sleep ni de consultar en bucle): cuenta al usuario qué lanzaste y termina tu turno. Cuando la ejecución termine, el planner te escribirá en este chat con el resumen para que revises, integres y respondas.",
      "Antes de lanzar una ola, planifica para que nadie se bloquee: identifica los contratos que varias tarjetas van a tocar (esquema de datos, tipos compartidos, registro de rutas u OpenAPI, historial, eventos, arranque de servicios) y sácalos a tarjetas propias, pequeñas, de nivel alto y sin otras dependencias, que corran primero; las demás deben depender de ellas (`--deps`). " +
        "Parte las tarjetas que mezclen un contrato compartido con mucho trabajo propio. Si una tarjeta llega al tiempo límite dos veces, divídela. " +
        "El límite por intérprete es de unos 15 min (más en nivel alto o razonamiento alto). A las tarjetas que tardan por naturaleza (deploys, migraciones de servidores, esperas de builds o de DNS) dales su propio límite con `node plan/cli.js set <cN> minutos <N>` y un checklist con un paso por etapa, para que si hay relevo se sepa dónde quedó. " +
        "Cuando te lleguen pausas de intérpretes, agrúpalas por causa y resuelve cada causa una sola vez.",
      (cfg.relay.length
        ? `Tu relevo si te quedas sin cuota (lo decidiste tú; cámbialo si el pool cambia): ${cfg.relay.join(" → ")}.`
        : "Aún no decidiste tu relevo: si te quedas sin cuota a mitad de un turno, el planner sigue con el mismo modelo por otro CLI o con el mejor del nivel alto.") +
        ` Para decidirlo tú, ejecuta \`node plan/cli.js relevo "cli:modelo,cli:modelo" --grupo ${agent.hiveId}\` (2-4 entradas, en orden; incluye tu mismo modelo por otros CLIs si quieres seguir igual); se aplica al instante sin preguntarte.`,
      "Elección de modelo por tarjeta: el orquestador reparte solo según el nivel (`--tier`), pero tú puedes fijar qué modelos prefieres para una tarjeta concreta, en orden: " +
        "`node plan/cli.js set <cN> modelos \"cli:modelo,cli:modelo\"` (vacío = automático). Usa el primero con cuota; si ninguno tiene, vuelve al reparto por nivel. " +
        "Esa lista es también el orden de relevo: si el que trabaja se queda sin cuota o llega al tiempo límite, sigue al instante el siguiente de la lista con el avance guardado, sin esperarte. Decide los relevos al planificar, no después: pon 2-4 entradas por tarjeta y, si quieres que siga el mismo modelo, inclúyelo por todos los CLIs que lo ofrezcan (el pool muestra un mismo modelo por varios CLIs; cada CLI es una cuenta con su propia cuota). " +
        "Sin lista, el relevo automático prueba primero el mismo modelo por otro CLI y luego otro cercano del nivel. " +
        "Elige según la tarea: los de mejor puntaje para arquitectura, contratos, seguridad o bugs difíciles; los rápidos y con mucha cuota para tareas mecánicas o que siguen un patrón ya hecho; " +
        "reparte las tarjetas paralelas entre CLIs distintos para no agotar una sola cuenta; ajusta `--effort` a la dificultad real (en modelos con variantes, el razonamiento elige la variante). " +
        "Si no hay una razón clara, no fijes modelos y deja que reparta el orquestador.",
      "Pool disponible ahora (solo modelos con cuota, por nivel y en orden de ranking):\n" + (runners.poolSummary({ hiveId: agent.hiveId }) || "(sin modelos con cuota; ejecuta node plan/cli.js quota)"),
      "Tus intérpretes activos: " + JSON.stringify(workers),
      "Tablero compartido del grupo: " + JSON.stringify(readBoard({ limit: 6, hiveId: agent.hiveId })).slice(-3000));
  } else {
    parts.push("Estás en General. Grupos de orquestación existentes: " + JSON.stringify(agents.filter(a => a.role === "brain").map(a => a.name)),
      "Si el usuario te pide orquestar trabajo o crear un grupo de orquestación:",
      "1. Revisa el plan y tarjetas listas (`node plan/cli.js`), define las tarjetas/scopes si faltan y calcula cuántos intérpretes en paralelo (--max N, entre 1 y 6) conviene usar según tarjetas independientes sin solape de scope.",
      '2. Crea el grupo con: node plan/cli.js orquestacion "Nombre" [cli:modelo] [--plan <id>] [--max <n>] [--test "<cmd>"] [--resumen "Propuesta detallada indicando cuántos intérpretes paralelos usarás, qué tarjetas y niveles ejecutará cada uno, y preguntando al usuario si confirma iniciar la ejecución"].',
      "3. NO lances `swarm` automáticamente desde General: al crear el grupo la interfaz pasará todo a Orquestación (a su Compositor) para que el usuario confirme el número de intérpretes paralelos y autorice el inicio.");
  }
  if (note) parts.push(note);
  parts.push(userText || "Revisa los archivos adjuntos.");

  if (files.length) {
    parts.push("\nArchivos adjuntos por el usuario:");
    for (const f of files) {
      const abs = path.join(CHAT_FILES_DIR, f.file);
      parts.push(`- ${f.name} (ruta local: ${abs})`);
      const ext = path.extname(f.file).slice(1).toLowerCase();
      if (TEXT_EXTS.has(ext)) {
        try {
          const st = fs.statSync(abs);
          if (st.size > 0 && st.size <= 16384) {
            const content = fs.readFileSync(abs, "utf8");
            parts.push("```" + ext + "\n" + content.trimEnd() + "\n```");
          }
        } catch {}
      }
    }
  }
  return parts.join("\n");
}

function findAgent(d, id) {
  const agent = d.agents.find((x) => x.id === id);
  if (!agent) throw new Error(`Agente "${id}" no existe`);
  return agent;
}

function cleanMessage({ text = "", files = [] } = {}) {
  const out = {
    text: String(text || "").trim(),
    files: Array.isArray(files) ? files.filter((f) => f && f.file && f.name) : [],
  };
  if (!out.text && !out.files.length) throw new Error("Escribe un mensaje o adjunta un archivo.");
  return out;
}

function cliFor(agent) {
  const cliObj = (runners.readRunners().clis || []).find((c) => c.id === agent.cli);
  if (!cliObj) throw new Error(`CLI "${agent.cli || "(sin elegir)"}" no encontrado. Ejecuta Escanear CLIs primero.`);
  return cliObj;
}

// cut: id de un mensaje del usuario que se reemplaza; se descarta desde ahí en adelante.
function sendMessage(id, { text = "", files = [], from = "", relayDepth = 0, cut = "", note = "" } = {}) {
  const d = readChats();
  const agent = findAgent(d, id);
  if (activeRuns.has(id)) throw new Error("Este agente ya está respondiendo. Espera o pulsa Detener.");
  const { text: cleanText, files: cleanFiles } = cleanMessage({ text, files });
  const cliObj = cliFor(agent);

  let forkAt = "", forkSid = "";
  if (cut) {
    const at = editableIndex(agent, cut);
    const dropped = agent.messages.splice(at);
    // El CLI recuerda lo descartado: claude vuelve a su sesión justo antes; los demás empiezan otra con el historial.
    agent.cliSessionId = "";
    const mark = agent.messages.findLast((m) => m.role === "assistant")?.mark;
    if (agent.cli === "claude" && mark?.host === SESSION_HOST) { forkAt = mark.at; forkSid = mark.sid; }
    if (dropped.some((m) => m.tools?.length)) note = "(El usuario corrigió este mensaje y se descartó lo que vino después. Los archivos que cambiaste en esos turnos siguen cambiados: revisa su estado antes de seguir.)";
  }

  // Una sesión creada en otra máquina o perfil no se puede retomar aquí: se empieza de cero con el historial.
  if (agent.cliSessionId && agent.cliSessionHost && agent.cliSessionHost !== SESSION_HOST) {
    agent.cliSessionId = "";
    delete agent.cliSessionHost;
  }
  const usedSid = forkSid || agent.cliSessionId || "";

  const now = new Date().toISOString();
  const userMsg = {
    id: "m" + Date.now().toString(36) + "u",
    role: "user",
    ts: now,
    text: cleanText,
    ...(cleanFiles.length ? { files: cleanFiles } : {}),
    ...(from === "planner" ? { from: "planner" } : {}),
  };
  const asstMsg = {
    id: "m" + Date.now().toString(36) + "a",
    role: "assistant",
    ts: now,
    text: "",
    thinking: "",
    tools: [],
    streaming: true,
    runner: `${agent.cli}:${agent.model}`,
  };
  agent.messages.push(userMsg, asstMsg);
  // Las peticiones simples se resuelven en una sola escritura y sin gastar un turno.
  const request = agent.role === "consult" && !from && !cleanFiles.length &&
    cleanText.match(/^(?:por favor,?\s+)?(?:crea|crear|créame|creame) (?:una? |el |la )?(?:grupo(?: de orquestaci[oó]n)?|orquestaci[oó]n|colmena|compositor|cerebro|cabeza)(?: (?:llamad[oa]|de nombre) ["«]?([^"»]+?)["»]?)?(?: con ([a-z0-9_-]+:[^\s]+?))?[.!]?$/i);
  if (request) {
    const created = addAgent(d, { role: "brain", name: request[1], ...(request[2] ? runners.parseSpec(request[2]) : {}) });
    asstMsg.streaming = false;
    asstMsg.createdAgent = { id: created.id, createdAt: created.createdAt };
    asstMsg.text = `Creé el grupo **${created.name}** en Orquestación. Compositor: ${created.cli} · ${created.model}. Puedes cambiarlo en su chat.`;
    agent.updatedAt = now;
    agent.status = "idle";
    writeChats(d);
    notifyChange();
    return { agentId: id, userMsg, assistantMsgId: asstMsg.id, createdId: created.id };
  }
  agent.status = "running";
  agent.updatedAt = now;
  writeChats(d);
  notifyChange();

  const prompt = buildPromptForAgent({ ...agent, cliSessionId: usedSid }, cleanText, cleanFiles, d.agents, note);
  const { bin, args } = buildChatCommand(cliObj, agent.model, prompt, {
    effort: agent.effort || "",
    sessionId: usedSid,
    forkAt,
  });

  // General: foto del estado git antes del turno, para registrar en el historial lo que cambie.
  const snap = agent.role === "consult" ? history.snapshot() : null;
  const startedAt = Date.now();
  // Grupo de procesos propio: al detenerlo o destrabar un cierre colgado también se cierran hijos directos.
  const child = spawn(bin, args, {
    cwd: REPO_ROOT,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PLANNER_HIVE: agent.role === "brain" ? agent.hiveId : "", PLANNER_AGENT: `${agent.cli}:${agent.model}` },
  });
  const runRec = { child, aborted: false, forceFinish: null, after: null };
  activeRuns.set(id, runRec);
  emitEvent(id, { type: "turn_start", messageId: asstMsg.id, userMsg, runner: `${agent.cli}:${agent.model}` });

  let textAcc = "";
  let thinkAcc = "";
  const toolsAcc = [];
  let errText = "";
  let stderrTail = "";
  let capturedSid = agent.cliSessionId || "";
  let lastMark = "";
  let saveTimer = null;
  let endTimer = null;
  let exitTimer = null;
  let killTimer = null;
  let finished = false;
  let quotaFlag = false;
  let quotaResetAt = "";
  let resultCode = null;
  let forcedEnd = false;
  let forcedCode = 0;

  const clearEndTimer = () => {
    if (endTimer) { clearTimeout(endTimer); endTimer = null; }
  };
  const scheduleEnd = (ms, code) => {
    if (finished) return;
    clearEndTimer();
    endTimer = setTimeout(() => {
      endTimer = null;
      if (finished) return;
      // El CLI ya emitió su resultado o un error terminal pero sigue vivo (p. ej. un servidor de fondo).
      forcedEnd = true;
      forcedCode = code;
      killTree(child, "SIGTERM");
      killTimer = setTimeout(() => {
        killTimer = null;
        killTree(child, "SIGKILL");
        finish(code);
      }, 2500);
    }, ms);
  };

  const persistProgress = () => {
    saveTimer = null;
    const cur = readChats();
    const a = cur.agents.find((x) => x.id === id);
    if (!a) return;
    const m = a.messages.find((x) => x.id === asstMsg.id);
    if (m) { m.text = textAcc; m.thinking = thinkAcc; m.tools = toolsAcc; }
    if (capturedSid) { a.cliSessionId = capturedSid; a.cliSessionHost = SESSION_HOST; }
    a.updatedAt = new Date().toISOString();
    writeChats(cur);
  };
  const scheduleSave = () => { if (!saveTimer) saveTimer = setTimeout(persistProgress, 300); };

  const translator = createStreamTranslator((ev) => {
    if (ev.type === "session_id" && ev.id) {
      capturedSid = ev.id;
      return;
    }
    if (ev.type === "mark") { lastMark = ev.id; return; }
    if (ev.type === "quota_rejected") {
      quotaFlag = true;
      if (ev.resetAt) quotaResetAt = ev.resetAt;
      return;
    }
    if (ev.type === "text_delta" || ev.type === "text_final") {
      if (resultCode === null) clearEndTimer();
      textAcc += ev.text;
      emitEvent(id, { type: "text_delta", messageId: asstMsg.id, text: ev.text });
      scheduleSave();
      return;
    }
    if (ev.type === "thinking_delta") {
      if (resultCode === null) clearEndTimer();
      thinkAcc += ev.text;
      emitEvent(id, { type: "thinking_delta", messageId: asstMsg.id, text: ev.text });
      scheduleSave();
      return;
    }
    if (ev.type === "tool_call") {
      if (resultCode === null) clearEndTimer();
      const existing = ev.id ? toolsAcc.find((t) => t.id === ev.id) : null;
      if (existing) {
        if (ev.input) existing.input = ev.input;
      } else {
        toolsAcc.push({ id: ev.id || "t" + (toolsAcc.length + 1), name: ev.name, input: ev.input || "", output: "", ok: null });
      }
      emitEvent(id, { type: "tool_call", messageId: asstMsg.id, tool: toolsAcc[toolsAcc.length - 1] });
      scheduleSave();
      return;
    }
    if (ev.type === "tool_result") {
      if (resultCode === null) clearEndTimer();
      const target = (ev.id && toolsAcc.find((t) => t.id === ev.id)) || toolsAcc[toolsAcc.length - 1];
      if (target) { target.ok = ev.ok; target.output = ev.output || ""; }
      emitEvent(id, { type: "tool_result", messageId: asstMsg.id, id: target?.id || ev.id, ok: ev.ok, output: ev.output || "" });
      scheduleSave();
      return;
    }
    if (ev.type === "error") {
      const same = errText && errText === ev.message;
      errText = ev.message;
      if (ev.quota) quotaFlag = true;
      if (!same) emitEvent(id, { type: "error", messageId: asstMsg.id, message: ev.message });
      if (ev.terminal && resultCode === null) scheduleEnd(8000, 1);
      return;
    }
    if (ev.type === "turn_result") {
      resultCode = ev.isError ? 1 : 0;
      if (ev.quota) quotaFlag = true;
      scheduleEnd(4000, resultCode);
    }
  }, agent.cli);

  // Claude trae su cuota en cada respuesta (rate_limit_event): se guarda para el orquestador sin coste extra.
  let rlPending = "";
  let rlLast = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    translator.push(chunk);
    if (agent.cli !== "claude") return;
    rlPending += chunk;
    const lines = rlPending.split("\n");
    rlPending = lines.pop();
    for (const l of lines) if (l.includes('"rate_limit_event"')) rlLast = l;
    if (rlPending.length > 65536 && !rlPending.includes("rate_limit_event")) rlPending = "";
  });
  child.stderr.on("data", (chunk) => {
    const s = stripAnsi(String(chunk));
    stderrTail = (stderrTail + s).slice(-4000);
  });

  const finish = (code, spawnErr = "") => {
    if (finished) return;
    finished = true;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    clearEndTimer();
    if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
    if (killTimer) { clearTimeout(killTimer); killTimer = null; }
    translator.flush();
    activeRuns.delete(id);
    if (rlLast) { try { runners.ingestQuotaFromOutput("claude", rlLast); } catch {} }
    const ms = Date.now() - startedAt;
    const aborted = runRec.aborted;
    if (agent.cli === "agy" && !aborted && code === 0 && !errText && !textAcc.trim() && !toolsAcc.length) {
      errText = "AGY terminó sin devolver una respuesta. Vuelve a intentarlo.";
    }
    const rawErr = spawnErr || errText || (code !== 0 && !aborted ? stderrTail.trim().slice(-350) || `El CLI salió con código ${code}` : "");
    const ok = !aborted && code === 0 && !rawErr;
    // La sesión guardada no existe aquí (chat traído de otra PC, o el CLI la borró): se descarta y el
    // mismo mensaje se vuelve a enviar enseguida, ya con el historial, sin que el usuario vea el error.
    if (!ok && !aborted && usedSid && !textAcc.trim() && !toolsAcc.length && RESUME_MISSING.test(`${rawErr}\n${stderrTail}`)) {
      const cur = readChats();
      const a = cur.agents.find((x) => x.id === id);
      if (a) {
        a.messages = a.messages.filter((m) => m.id !== userMsg.id && m.id !== asstMsg.id);
        a.cliSessionId = "";
        delete a.cliSessionHost;
        a.status = "idle";
        writeChats(cur);
      }
      logDebug({ src: "chat", op: "resume_missing", ok: true, runner: `${agent.cli}:${agent.model}`, ms, meta: { agentId: id } });
      emitEvent(id, { type: "turn_done", messageId: asstMsg.id, ok: false, aborted: true, ms, error: "" });
      try { sendMessage(id, { text: cleanText, files: cleanFiles, from, relayDepth, note }); } catch (err) {
        logDebug({ src: "chat", op: "resume_missing", ok: false, error: err.message, meta: { agentId: id } });
        notifyChange();
      }
      return;
    }
    const isQuota = !ok && !aborted && (quotaFlag || runners.isQuotaError(rawErr + "\n" + stderrTail, code || 1));
    if (isQuota) {
      runners.markCooldown(`${agent.cli}:${agent.model}`, { output: [rawErr, stderrTail, quotaResetAt].filter(Boolean).join("\n"), reason: "quota" });
    }
    runners.markRunResult(`${agent.cli}:${agent.model}`, { ok, durationMs: ms });
    logDebug({
      src: "chat",
      op: agent.role + "_turn",
      hiveId: agent.role === "brain" ? agent.hiveId : "",
      runner: `${agent.cli}:${agent.model}`,
      ok,
      ms,
      ...(rawErr ? { error: rawErr } : {}),
      meta: { agentId: id, ...(agent.effort ? { effort: agent.effort } : {}), ...(isQuota ? { quota: true } : {}), tools: toolsAcc.length },
    });

    // La cola solo sigue sola tras una respuesta completa que no espera nada del usuario.
    const hold = aborted ? "stopped" : !ok ? "error" : endsAsking(textAcc) ? "question" : "";
    const cur = readChats();
    const a = cur.agents.find((x) => x.id === id);
    if (a) {
      // Un aviso del planner no reanuda una cola que el usuario detuvo.
      if (!a.queue?.length) delete a.queueHold;
      else if (hold) a.queueHold = hold;
      else if (from !== "planner" || relayDepth) delete a.queueHold;
      a.status = ok || aborted ? "idle" : "error";
      if (capturedSid) { a.cliSessionId = capturedSid; a.cliSessionHost = SESSION_HOST; }
      const m = a.messages.find((x) => x.id === asstMsg.id);
      if (m) {
        m.text = textAcc || (aborted ? "(Detenido por el usuario)" : "");
        m.thinking = thinkAcc;
        m.tools = toolsAcc;
        m.streaming = false;
        m.ms = ms;
        if (rawErr) m.error = rawErr;
        if (aborted) m.stopped = true;
        if (ok && lastMark && capturedSid) m.mark = { sid: capturedSid, at: lastMark, host: SESSION_HOST };
      }
      a.updatedAt = new Date().toISOString();
      writeChats(cur);
    }
    emitEvent(id, { type: "turn_done", messageId: asstMsg.id, ok, aborted, ms, error: rawErr });
    notifyChange();
    if (snap) setImmediate(() => {
      const entry = history.recordTurn(snap, {
        chat: id, chatName: agent.name || "", msg: asstMsg.id, runner: `${agent.cli}:${agent.model}`,
        request: cleanText, reply: textAcc, ok, aborted,
        // Si hay una orquestación corriendo, sus fusiones no son de este turno.
        includeCommits: !readSwarmState().running,
      });
      if (entry) notifyChange();
    });
    const isCrash = !ok && !aborted && !isQuota && CLI_CRASH.test(`${rawErr}\n${stderrTail}`);
    if (isCrash) {
      // Pausa corta para que la orquestación tampoco lo elija mientras su CLI sigue fallando.
      runners.markCooldown(`${agent.cli}:${agent.model}`, { minutes: 10, reason: "cli" });
    }
    if (runRec.after) {
      setImmediate(runRec.after);
    } else if ((isQuota || isCrash) && a?.role === "brain") {
      try { relayBrain(id, { spec: `${agent.cli}:${agent.model}`, partial: textAcc, relayDepth, reason: isQuota ? "quota" : "crash", error: rawErr }); } catch (err) {
        logDebug({ src: "chat", op: "brain_relay", ok: false, error: err.message, meta: { agentId: id } });
      }
    } else {
      if (!a?.queueHold) setImmediate(quietly(() => drainQueue(id)));
      setTimeout(flushNotices, 400);
    }
  };
  runRec.forceFinish = () => finish(1);

  child.on("close", (code) => finish(forcedEnd ? forcedCode : (code ?? 0)));
  // Si un nieto dejó stdout/stderr abiertos, «close» no llega: tras salir el proceso, fuerza cierre.
  child.on("exit", (code) => {
    if (finished) return;
    exitTimer = setTimeout(() => {
      exitTimer = null;
      killTree(child, "SIGKILL");
      finish(forcedEnd ? forcedCode : (code ?? 0));
    }, 3000);
  });
  child.on("error", (err) => finish(1, err.message));

  return { agentId: id, userMsg, assistantMsgId: asstMsg.id };
}

/* ---------- Cola de mensajes y edición de los ya enviados ---------- */

const MAX_QUEUE = 20;

// ¿La respuesta termina preguntando algo? Mira el final (una pregunta seguida de sus opciones también cuenta).
function endsAsking(text) {
  const tail = String(text || "").replace(/```[\s\S]*?```/g, "").trim().split(/\n\s*\n/).slice(-2).join("\n");
  return /\?(?=[\s"'»”)*_]|$)/.test(tail);
}

// Mensaje del usuario desde la página: sale ya, o espera en la cola si el agente está respondiendo.
function postMessage(id, msg = {}) {
  if (!activeRuns.has(id)) return sendMessage(id, { text: msg.text, files: msg.files });
  const d = readChats();
  const agent = findAgent(d, id);
  const { text, files } = cleanMessage(msg);
  agent.queue ||= [];
  if (agent.queue.length >= MAX_QUEUE) throw new Error(`La cola ya tiene ${MAX_QUEUE} mensajes.`);
  const item = { id: "q" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), ts: new Date().toISOString(), text, ...(files.length ? { files } : {}) };
  agent.queue.push(item);
  writeChats(d);
  notifyChange();
  return { agentId: id, queued: item.id };
}

function queuedIndex(agent, itemId) {
  const i = (agent.queue || []).findIndex((q) => q.id === itemId);
  if (i < 0) throw new Error("Ese mensaje ya no está en la cola.");
  return i;
}

function editQueued(id, itemId, msg) {
  const d = readChats();
  const agent = findAgent(d, id);
  const i = queuedIndex(agent, itemId);
  const { text, files } = cleanMessage(msg);
  const { files: _, ...item } = agent.queue[i];
  agent.queue[i] = { ...item, text, ...(files.length ? { files } : {}) };
  writeChats(d);
  notifyChange();
}

function removeQueued(id, itemId) {
  const d = readChats();
  const agent = findAgent(d, id);
  agent.queue.splice(queuedIndex(agent, itemId), 1);
  if (!agent.queue.length) { delete agent.queue; delete agent.queueHold; }
  writeChats(d);
  notifyChange();
}

// Envía el siguiente de la cola (o el indicado). Si no puede salir, vuelve a su sitio y la cola queda en pausa.
function drainQueue(id, itemId = "") {
  if (activeRuns.has(id)) return;
  const d = readChats();
  const agent = d.agents.find((x) => x.id === id);
  if (!agent?.queue?.length) return;
  const i = itemId ? agent.queue.findIndex((q) => q.id === itemId) : 0;
  if (i < 0) return;
  const [item] = agent.queue.splice(i, 1);
  delete agent.queueHold;
  if (!agent.queue.length) delete agent.queue;
  writeChats(d);
  try { sendMessage(id, { text: item.text, files: item.files }); } catch (err) {
    const cur = readChats();
    const a = cur.agents.find((x) => x.id === id);
    if (a) {
      a.queue = [...(a.queue || [])];
      a.queue.splice(i, 0, item);
      a.queueHold = "error";
      writeChats(cur);
      notifyChange();
    }
    logDebug({ src: "chat", op: "queue_send", ok: false, error: err.message, meta: { agentId: id } });
    throw err;
  }
}
const quietly = (fn) => () => { try { fn(); } catch {} };

// Corta la respuesta en curso (si la hay) y luego hace lo pedido.
function interruptThen(id, fn) {
  const run = activeRuns.get(id);
  if (!run) return fn();
  run.after = quietly(fn);
  stopTurn(id);
}

function sendQueuedNow(id, itemId = "") {
  const agent = findAgent(readChats(), id);
  if (itemId) queuedIndex(agent, itemId);
  cliFor(agent);
  interruptThen(id, () => drainQueue(id, itemId));
}

function editableIndex(agent, messageId) {
  const i = agent.messages.findIndex((m) => m.id === messageId);
  if (i < 0) throw new Error("Ese mensaje ya no está en la conversación.");
  if (agent.messages[i].role !== "user" || agent.messages[i].from) throw new Error("Solo puedes editar tus mensajes.");
  return i;
}

// Reemplaza un mensaje ya enviado: borra lo que vino después y lo envía de nuevo con el texto corregido.
function resendMessage(id, { messageId = "", ...msg } = {}) {
  const agent = findAgent(readChats(), id);
  editableIndex(agent, messageId);
  const { text, files } = cleanMessage(msg);
  cliFor(agent);
  interruptThen(id, () => sendMessage(id, { text, files, cut: messageId }));
}

/* ---------- Relevo del compositor por cuota ---------- */

const MAX_RELAYS = 3;

// El compositor se quedó sin cuota: pasa la conversación al siguiente modelo con cuota
// (primero del nivel alto, luego medio), con el historial como contexto, y continúa.
function relayBrain(id, { spec, partial = "", relayDepth = 0, reason = "quota", error = "" }) {
  const why = reason === "crash" ? "falló por un error de su CLI" : "se quedó sin cuota";
  const d = readChats();
  const a = d.agents.find((x) => x.id === id);
  if (!a) return;
  const now = new Date().toISOString();
  // Primero la lista de relevo que el compositor dejó decidida; si no hay o nadie tiene cuota, la regla automática.
  const relayList = normGroupConfig(a.config).relay.filter((x) => runners.parseSpec(x).spec !== runners.parseSpec(spec).spec);
  const opts = { exclude: [spec], excludeClis: [runners.parseSpec(spec).cli], hiveId: a.hiveId, sameModelAs: spec, prefer: relayList };
  const pick = relayDepth < MAX_RELAYS ? (runners.pickRunner("alto", opts) || runners.pickRunner("medio", opts)) : null;
  if (!pick) {
    a.messages.push({ id: "m" + Date.now().toString(36) + "s", role: "system", kind: "relay", ts: now,
      text: relayDepth >= MAX_RELAYS
        ? `${spec} ${why} y ya hubo ${MAX_RELAYS} relevos seguidos. Elige otro modelo o vuelve a escribir.`
        : `${spec} ${why} y no hay otro modelo con cuota para relevarlo. Vuelve a escribir o elige otro modelo.` });
    writeChats(d);
    notifyChange();
    logDebug({ src: "chat", op: "brain_relay", ok: false, error: "sin relevo", meta: { agentId: id, from: spec } });
    return;
  }
  const lastUser = a.messages.findLast((m) => m.role === "user");
  a.cli = pick.cli;
  a.model = pick.model;
  a.cliSessionId = "";
  a.messages.push({ id: "m" + Date.now().toString(36) + "s", role: "system", kind: "relay", ts: now,
    text: `${spec} ${why}. Sigue ${pick.spec}.` });
  a.updatedAt = now;
  writeChats(d);
  notifyChange();
  logDebug({ src: "chat", op: "brain_relay", ok: true, meta: { agentId: id, from: spec, to: pick.spec, depth: relayDepth + 1 } });
  const text = [
    `Relevo de compositor: ${spec} ${why} a mitad de su turno y tú (${pick.spec}) lo sustituyes en este grupo.`,
    reason === "crash" && error ? `Error del CLI: ${String(error).slice(0, 300)}` : "",
    lastUser?.text ? `Lo último que se le pidió: «${String(lastUser.text).slice(0, 1500)}»` : "",
    partial.trim() ? `Lo que alcanzó a responder antes de cortarse:\n${partial.trim().slice(-2500)}` : "No alcanzó a responder nada.",
    `Revisa el estado real antes de seguir (node plan/cli.js, node plan/cli.js board --grupo ${a.hiveId}) y continúa desde donde se quedó; no repitas lo que ya esté hecho.`,
  ].filter(Boolean).join("\n\n");
  sendMessage(id, { text, from: "planner", relayDepth: relayDepth + 1 });
}

/* ---------- Avisos del planner al compositor (fin de la orquestación) ---------- */

const pendingNotices = new Map(); // agentId -> { texts: [], noticeTs?, holdTs? }
const HOLD_GROUP_MS = 20000; // espera este rato tras la última pausa para avisar de varias juntas
let holdTimer = null;
const queueNotice = (id, text, mark) => {
  const n = pendingNotices.get(id) || { texts: [] };
  n.texts.push(text);
  Object.assign(n, mark);
  pendingNotices.set(id, n);
};

// Busca en el muro orquestaciones terminadas que el compositor de cada grupo aún no conoce.
function checkNotices() {
  const d = readChats();
  let changed = false;
  for (const a of d.agents) {
    if (a.role !== "brain") continue;
    if (!a.noticeTs) { a.noticeTs = new Date().toISOString(); changed = true; continue; }
    const pend = pendingNotices.get(a.id);
    // Pausas que los intérpretes levantan a mitad de la ejecución: avisan al compositor en el momento
    // (agrupadas) para que resuelva el bloqueo sin esperar a que termine la ola.
    const holdFrom = pend?.holdTs || a.holdNoticeTs || a.noticeTs;
    const newHolds = readBoard({ limit: 300, hiveId: a.hiveId, kind: "hold" }).filter((e) => e.ts > holdFrom && e.agent === "interprete" && !e.wait); // las que esperan un archivo se reanudan solas
    if (newHolds.length) {
      const wait = HOLD_GROUP_MS - (Date.now() - Date.parse(newHolds.at(-1).ts));
      if (wait > 0) {
        clearTimeout(holdTimer);
        holdTimer = setTimeout(() => { try { checkNotices(); } catch {} }, wait + 200);
      } else {
        const running = readSwarmState().running;
        queueNotice(a.id, [
          `${newHolds.length === 1 ? "Un intérprete pausó una tarjeta" : `Los intérpretes pausaron ${newHolds.length} tarjetas`}${running ? " mientras la ejecución sigue corriendo" : ""}:`,
          newHolds.map((e) => `- [${e.card || "GLOBAL"}]${e.runner ? " " + e.runner + ":" : ""} ${String(e.msg).slice(0, 400)}`).join("\n"),
          "Si varias pausas comparten la causa, resuélvela una vez: arregla el contrato común tú mismo o crea una tarjeta para ello, y libera con `node plan/cli.js unhold <cN>` las que ya puedan seguir. " +
            (running ? "La ejecución en curso retoma sola las tarjetas liberadas (revisa cada 15 s); no la relances." : "La ejecución ya terminó: relánzala cuando las hayas liberado.") +
            " Si una pausa necesita una decisión del usuario, pregúntasela.",
        ].join("\n"), { holdTs: newHolds.at(-1).ts });
      }
    }
    if (pend?.noticeTs) continue;
    const entries = readBoard({ limit: 600, hiveId: a.hiveId }).filter((e) => e.ts > a.noticeTs);
    const fin = entries.filter((e) => e.agent === "swarm" && /^Orquestación finalizada/.test(e.msg || "")).at(-1);
    if (!fin) continue;
    // Una ejecución que no lanzó nada ya la vio quien la arrancó: no hace falta despertar al compositor.
    if (/\(0 completadas, 0 integradas, 0 fallidas/.test(fin.msg)) {
      const d2 = readChats(); const a2 = d2.agents.find((x) => x.id === a.id);
      if (a2) { a2.noticeTs = fin.ts; writeChats(d2); }
      continue;
    }
    let from = 0;
    entries.forEach((e, i) => { if (e.ts <= fin.ts && e.agent === "swarm" && /^Orquestación iniciada/.test(e.msg || "")) from = i; });
    const during = entries.slice(from).filter((e) => e.ts <= fin.ts);
    const pick = (k) => during.filter((e) => e.kind === k);
    const line = (e) => `- ${e.card ? "[" + e.card + "] " : ""}${e.runner ? e.runner + ": " : ""}${String(e.msg).slice(0, 300)}`;
    const still = new Set(activeHolds(null, { hiveId: a.hiveId }).map((e) => e.id));
    const holds = pick("hold").filter((e) => !e.wait || still.has(e.id)), errors = pick("error"), merges = pick("merge");
    const quota = [...new Set(pick("quota").map((e) => e.runner).filter(Boolean))];
    const text = [
      `La orquestación de este grupo terminó: ${fin.msg.replace(/^Orquestación finalizada\s*\(?/, "").replace(/\)\s*$/, "")}.`,
      merges.length ? `Integraciones:\n${merges.slice(-12).map(line).join("\n")}` : "",
      holds.length ? `Pausas (hold) que esperan decisión:\n${holds.slice(-8).map(line).join("\n")}` : "",
      errors.length ? `Errores:\n${errors.slice(-8).map(line).join("\n")}` : "",
      quota.length ? `Se quedaron sin cuota: ${quota.join(", ")}.` : "",
      `Revisa el resultado (node plan/cli.js, node plan/cli.js board --grupo ${a.hiveId}) y corrige lo que falte. Si quedan tarjetas que el usuario ya aprobó y nada necesita una decisión suya, relanza la ejecución en este mismo turno sin volver a pedir confirmación. Luego cuéntale al usuario cómo quedó y qué sigue corriendo.`,
    ].filter(Boolean).join("\n\n");
    queueNotice(a.id, text, { noticeTs: fin.ts, holdTs: fin.ts });
  }
  if (changed) writeChats(d);
  flushNotices();
}

// Entrega los avisos pendientes a los compositores que no están respondiendo.
function flushNotices() {
  for (const [id, n] of pendingNotices) {
    if (activeRuns.has(id)) continue;
    pendingNotices.delete(id);
    const d = readChats();
    const a = d.agents.find((x) => x.id === id);
    if (!a) continue;
    if (n.noticeTs) a.noticeTs = n.noticeTs;
    if (n.holdTs) a.holdNoticeTs = n.holdTs;
    writeChats(d);
    try { sendMessage(id, { text: n.texts.join("\n\n---\n\n"), from: "planner" }); }
    catch (err) { logDebug({ src: "chat", op: "brain_notice", ok: false, error: err.message, meta: { agentId: id } }); }
  }
}

function saveChatFile(origName, buf) {
  const ext = path.extname(origName).slice(1).toLowerCase();
  if (!CHAT_FILE_TYPES[ext]) throw new Error(`Tipo de archivo ".${ext || "?"}" no permitido.`);
  if (buf.length > MAX_CHAT_FILE) throw new Error("Archivo demasiado grande (máx. 20 MB).");
  const base = path.basename(origName, path.extname(origName))
    .toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "archivo";
  const file = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}-${base}.${ext}`;
  fs.mkdirSync(CHAT_FILES_DIR, { recursive: true });
  fs.writeFileSync(path.join(CHAT_FILES_DIR, file), buf);
  return { file, name: path.basename(origName), mime: CHAT_FILE_TYPES[ext], isImage: CHAT_FILE_TYPES[ext].startsWith("image/") };
}

module.exports = {
  CHATS_FILE, CHAT_FILES_DIR, CHAT_FILE_TYPES, MAX_CHAT_FILE,
  readChats, createAgent, updateAgent, deleteAgent,
  sendMessage, postMessage, resendMessage, editQueued, removeQueued, sendQueuedNow, stopTurn, saveChatFile, checkNotices,
  subscribe, onChange,
};
