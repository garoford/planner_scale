// Gestor de conversaciones de agentes (General y Orquestación).
// Usa translator.js para convertir cualquier CLI local a eventos normalizados en HTML.
// Sin dependencias externas: puro Node estándar.
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { DATA_DIR, LOGS_DIR, normEffort, logDebug, readBoard, readSwarmState } = require("./store");
const runners = require("./runners");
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

function readChats() {
  try {
    const d = JSON.parse(fs.readFileSync(CHATS_FILE, "utf8"));
    d.agents = Array.isArray(d.agents) ? d.agents : [];
    // Si el servidor reinició, ningún agente quedó corriendo en memoria
    for (const a of d.agents) {
      if (a.status === "running" && !activeRuns.has(a.id)) a.status = "idle";
      // Las conversaciones de coordinación anteriores conservan su historial como colmenas.
      if (["orchestrator", "head"].includes(a.role)) a.role = "brain";
      a.role ||= "consult";
      if (a.role === "brain") a.hiveId ||= hiveKey(a);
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

const roles = { consult: "Consulta", brain: "Colmena" };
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
    const p = runners.pickRunner(tier);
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

function addAgent(d, { name = "", role = "consult", cli = "", model = "", effort = "" } = {}) {
  checkRole(role);
  const def = pickDefaultCliModel(role);
  const id = nextAgentId(d.agents);
  const names = new Set(d.agents.map(a => a.name));
  let num = 1;
  while (names.has(roles[role] + " " + num)) num++;
  if (cli && role !== "consult") {
    const runner = runners.readRunners().clis.find(c => c.id === cli);
    if (!runner || (model && model !== "default" && !runner.models.includes(model)))
      throw new Error("El modelo solicitado no está disponible en Colmena.");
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
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages: [],
  };
  if (role === "brain") agent.hiveId = hiveKey(agent);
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
    if (hiveRunning(a)) throw new Error("La colmena está ejecutando tarjetas.");
    if (patch.role === "brain") a.hiveId ||= hiveKey(a);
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
    if (hiveId !== a.hiveId || !/^a\d+-\d+$/.test(hiveId)) throw new Error("La colmena cambió. Actualiza el panel.");
    const dir = path.join(LOGS_DIR, hiveId);
    if (item === "executor") {
      if (!/^[\w-]+$/.test(cardId)) throw new Error("Tarjeta inválida.");
      const st = readSwarmState();
      if (st.running && st.hiveId === hiveId && st.workers?.[cardId]) throw new Error("Espera a que termine el ejecutor.");
      fs.rmSync(path.join(dir, cardId + ".log"), { force: true });
      notifyChange();
      return;
    }
    if (activeRuns.has(id) || hiveRunning(a)) throw new Error("Detén la ejecución de la colmena antes de borrar.");
    if (item === "brain") {
      a.messages = [];
      a.cliSessionId = "";
      a.status = "idle";
      a.updatedAt = new Date().toISOString();
    } else if (item === "hive") {
      if (fs.existsSync(dir)) {
        for (const file of fs.readdirSync(dir)) {
          if (/^[\w-]+\.log$/.test(file)) fs.unlinkSync(path.join(dir, file));
        }
      }
      d.agents.splice(d.agents.indexOf(a), 1);
    } else throw new Error("Selecciona el chat o la colmena que quieres eliminar.");
  } else {
    if (item || hiveId) throw new Error("El chat ya no pertenece a la colmena.");
    if (activeRuns.has(id)) throw new Error("Detén la respuesta antes de eliminar el chat.");
    d.agents.splice(d.agents.indexOf(a), 1);
  }
  writeChats(d);
  notifyChange();
}

function stopTurn(id) {
  const run = activeRuns.get(id);
  if (!run) return false;
  run.aborted = true;
  try { run.child.kill("SIGTERM"); } catch {}
  setTimeout(() => { try { run.child.kill("SIGKILL"); } catch {} }, 3000);
  return true;
}

function buildPromptForAgent(agent, userText, files, agents) {
  const parts = [];
  // Si no hay sesión nativa previa pero ya hay historial, inyectamos los últimos 6 mensajes
  if (!agent.cliSessionId && agent.messages.length > 2) {
    const prev = agent.messages.slice(-8, -2);
    parts.push("Contexto reciente de esta conversación:");
    for (const m of prev) {
      parts.push(`[${m.role === "user" ? "Usuario" : "Asistente"}]: ${String(m.text || "").slice(0, 1200)}`);
    }
    parts.push("");
  }
  if (agent.messages.length <= 2) {
    parts.push("Trabajas dentro de este proyecto con planner_scale (lee plan/AGENTS.md o usa `node plan/cli.js` si necesitas ver o editar el plan).");
    parts.push("");
  }
  if (agent.role === "brain") {
    const st = readSwarmState();
    const workers = st.running && st.hiveId === agent.hiveId ? Object.values(st.workers || {}) : [];
    parts.push(`Eres el cerebro de la colmena "${agent.name}". Planifica, asigna tareas por nivel y supervisa los cambios y pruebas de tus ejecutores.`,
      `Para ejecutar cuando lo pida el usuario usa node plan/cli.js swarm --grupo ${agent.hiveId} con el filtro de plan o tarjeta que corresponda.`,
      "Tus ejecutores activos: " + JSON.stringify(workers),
      "Muro compartido del proyecto: " + JSON.stringify(readBoard({ limit: 6 })).slice(-3000));
  } else {
    parts.push("Estás en General. Colmenas existentes: " + JSON.stringify(agents.filter(a => a.role === "brain").map(a => a.name)),
      'Si te piden crear una colmena, usa node plan/cli.js colmena "Nombre" [cli:modelo]. El chat nuevo será su cerebro. No inicies tareas sin petición.');
  }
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

function sendMessage(id, { text = "", files = [] } = {}) {
  const d = readChats();
  const agent = d.agents.find((x) => x.id === id);
  if (!agent) throw new Error(`Agente "${id}" no existe`);
  if (activeRuns.has(id)) throw new Error("Este agente ya está respondiendo. Espera o pulsa Detener.");

  const cleanText = String(text || "").trim();
  const cleanFiles = Array.isArray(files) ? files.filter((f) => f && f.file && f.name) : [];
  if (!cleanText && !cleanFiles.length) throw new Error("Escribe un mensaje o adjunta un archivo.");

  const rData = runners.readRunners();
  const cliObj = (rData.clis || []).find((c) => c.id === agent.cli);
  if (!cliObj) throw new Error(`CLI "${agent.cli || "(sin elegir)"}" no encontrado. Ejecuta Escanear CLIs primero.`);

  const now = new Date().toISOString();
  const userMsg = {
    id: "m" + Date.now().toString(36) + "u",
    role: "user",
    ts: now,
    text: cleanText,
    ...(cleanFiles.length ? { files: cleanFiles } : {}),
  };
  const asstMsg = {
    id: "m" + Date.now().toString(36) + "a",
    role: "assistant",
    ts: now,
    text: "",
    thinking: "",
    tools: [],
    streaming: true,
  };
  agent.messages.push(userMsg, asstMsg);
  // Las peticiones simples se resuelven en una sola escritura y sin gastar un turno.
  const request = agent.role === "consult" && !cleanFiles.length &&
    cleanText.match(/^(?:por favor,?\s+)?(?:crea|crear|créame|creame) (?:una? |el |la )?(?:colmena|grupo de orquestación|cerebro|cabeza)(?: (?:llamad[oa]|de nombre) ["«]?([^"»]+?)["»]?)?(?: con ([a-z0-9_-]+:[^\s]+?))?[.!]?$/i);
  if (request) {
    const created = addAgent(d, { role: "brain", name: request[1], ...(request[2] ? runners.parseSpec(request[2]) : {}) });
    asstMsg.streaming = false;
    asstMsg.createdAgent = { id: created.id, createdAt: created.createdAt };
    asstMsg.text = `Creé **${created.name}** en Orquestación. Cerebro: ${created.cli} · ${created.model}. Puedes cambiarlo en su chat.`;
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

  const prompt = buildPromptForAgent(agent, cleanText, cleanFiles, d.agents);
  const { bin, args } = buildChatCommand(cliObj, agent.model, prompt, {
    effort: agent.effort || "",
    sessionId: agent.cliSessionId || "",
  });

  const startedAt = Date.now();
  const child = spawn(bin, args, {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PLANNER_HIVE: agent.role === "brain" ? agent.hiveId : "", PLANNER_AGENT: `${agent.cli}:${agent.model}` },
  });
  const runRec = { child, aborted: false };
  activeRuns.set(id, runRec);
  emitEvent(id, { type: "turn_start", messageId: asstMsg.id, userMsg, runner: `${agent.cli}:${agent.model}` });

  let textAcc = "";
  let thinkAcc = "";
  const toolsAcc = [];
  let errText = "";
  let stderrTail = "";
  let capturedSid = agent.cliSessionId || "";
  let saveTimer = null;

  const persistProgress = () => {
    saveTimer = null;
    const cur = readChats();
    const a = cur.agents.find((x) => x.id === id);
    if (!a) return;
    const m = a.messages.find((x) => x.id === asstMsg.id);
    if (m) { m.text = textAcc; m.thinking = thinkAcc; m.tools = toolsAcc; }
    if (capturedSid) a.cliSessionId = capturedSid;
    a.updatedAt = new Date().toISOString();
    writeChats(cur);
  };
  const scheduleSave = () => { if (!saveTimer) saveTimer = setTimeout(persistProgress, 300); };

  const translator = createStreamTranslator((ev) => {
    if (ev.type === "session_id" && ev.id) {
      capturedSid = ev.id;
      return;
    }
    if (ev.type === "text_delta" || ev.type === "text_final") {
      textAcc += ev.text;
      emitEvent(id, { type: "text_delta", messageId: asstMsg.id, text: ev.text });
      scheduleSave();
      return;
    }
    if (ev.type === "thinking_delta") {
      thinkAcc += ev.text;
      emitEvent(id, { type: "thinking_delta", messageId: asstMsg.id, text: ev.text });
      scheduleSave();
      return;
    }
    if (ev.type === "tool_call") {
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
      const target = (ev.id && toolsAcc.find((t) => t.id === ev.id)) || toolsAcc[toolsAcc.length - 1];
      if (target) { target.ok = ev.ok; target.output = ev.output || ""; }
      emitEvent(id, { type: "tool_result", messageId: asstMsg.id, id: target?.id || ev.id, ok: ev.ok, output: ev.output || "" });
      scheduleSave();
      return;
    }
    if (ev.type === "error") {
      errText = ev.message;
      emitEvent(id, { type: "error", messageId: asstMsg.id, message: ev.message });
    }
  }, agent.cli);

  child.stdout.setEncoding("utf8").on("data", (chunk) => translator.push(chunk));
  child.stderr.on("data", (chunk) => {
    const s = stripAnsi(String(chunk));
    stderrTail = (stderrTail + s).slice(-4000);
  });

  const finish = (code, spawnErr = "") => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    translator.flush();
    activeRuns.delete(id);
    const ms = Date.now() - startedAt;
    const aborted = runRec.aborted;
    if (agent.cli === "agy" && !aborted && code === 0 && !errText && !textAcc.trim() && !toolsAcc.length) {
      errText = "AGY terminó sin devolver una respuesta. Vuelve a intentarlo.";
    }
    const rawErr = spawnErr || errText || (code !== 0 && !aborted ? stderrTail.trim().slice(-350) || `El CLI salió con código ${code}` : "");
    const ok = !aborted && code === 0 && !rawErr;
    const isQuota = !ok && !aborted && runners.isQuotaError(rawErr + "\n" + stderrTail, code);
    if (isQuota) {
      runners.markCooldown(`${agent.cli}:${agent.model}`, { output: rawErr + "\n" + stderrTail, reason: "quota" });
    }
    runners.markRunResult(`${agent.cli}:${agent.model}`, { ok, durationMs: ms });
    logDebug({
      src: "chat",
      op: agent.role + "_turn",
      runner: `${agent.cli}:${agent.model}`,
      ok,
      ms,
      ...(rawErr ? { error: rawErr } : {}),
      meta: { agentId: id, ...(agent.effort ? { effort: agent.effort } : {}), ...(isQuota ? { quota: true } : {}), tools: toolsAcc.length },
    });

    const cur = readChats();
    const a = cur.agents.find((x) => x.id === id);
    if (a) {
      a.status = ok || aborted ? "idle" : "error";
      if (capturedSid) a.cliSessionId = capturedSid;
      const m = a.messages.find((x) => x.id === asstMsg.id);
      if (m) {
        m.text = textAcc || (aborted ? "(Detenido por el usuario)" : "");
        m.thinking = thinkAcc;
        m.tools = toolsAcc;
        m.streaming = false;
        m.ms = ms;
        if (rawErr) m.error = rawErr;
      }
      a.updatedAt = new Date().toISOString();
      writeChats(cur);
    }
    emitEvent(id, { type: "turn_done", messageId: asstMsg.id, ok, aborted, ms, error: rawErr });
    notifyChange();
  };

  child.on("close", (code) => finish(code ?? 0));
  child.on("error", (err) => finish(1, err.message));

  return { agentId: id, userMsg, assistantMsgId: asstMsg.id };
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
  sendMessage, stopTurn, saveChatFile,
  subscribe, onChange,
};
