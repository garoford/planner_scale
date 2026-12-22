// Planner: planificador visual + consola en vivo de colmena. Sin dependencias: node server.js
// Sirve index.html y guarda el plan en data/plan.json (legible y editable por agentes).
// - GET/PUT /api/plan con ETag y lock atómico: nadie pisa a nadie.
// - GET /api/swarm, POST /api/swarm/*: estado de CLIs, cuotas, muro board.jsonl y arranque/parada de colmena.
// - GET /api/historial: cambios de archivos hechos desde General (data/historial.jsonl).
// - GET /api/events (SSE): avisa a la página cuando cambian plan.json, runners.json, board.jsonl o swarm.json.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { migrate } = require("./migrate");
const { FILES, FILE_TYPES, MAX_FILE, fileName } = require("./files");
const {
  DATA_DIR, PLAN_FILE, LOGS_DIR, BOARD_KINDS,
  withLock, getLastLockWaitMs, readPlanRaw, writePlanAtomic,
  appendBoard, readBoard, activeHolds, readSwarmState,
  logDebug, readDebug, clearDebug, summarizeDebug,
} = require("./store");
const runners = require("./runners");
const chat = require("./chat");
const history = require("./history");

const PORT = Number(process.env.PORT) || 5171;
const ROOT = __dirname;

const tag = (txt) => '"' + crypto.createHash("sha1").update(txt).digest("hex").slice(0, 16) + '"';
const upgradeFile = () => {
  const txt = readPlanRaw(); if (txt == null) return;
  try {
    const obj = JSON.parse(txt);
    if (migrate(obj)) withLock(() => writePlanAtomic(obj));
  } catch {}
};

const send = (res, code, body, type = "text/plain; charset=utf-8", extra = {}) => {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", ...extra });
  res.end(body);
};

const readBody = (req, limit = 5e6) => new Promise((resolve, reject) => {
  let body = "";
  req.on("data", (c) => { body += c; if (body.length > limit) { req.destroy(); reject(new Error("Cuerpo demasiado grande")); } });
  req.on("end", () => resolve(body));
  req.on("error", reject);
});

/* Aviso en vivo de cambios en plan.json y archivos de colmena */
const clients = new Set();
let lastTag = null, watchPlanT = null, watchSwarmT = null, watchHistT = null;
const broadcastPlan = () => {
  const txt = readPlanRaw(); if (txt == null) return;
  const t = tag(txt); if (t === lastTag) return; lastTag = t;
  for (const res of clients) res.write(`data: ${t}\n\n`);
};
const broadcastSwarm = () => {
  const stamp = Date.now().toString(36);
  for (const res of clients) res.write(`event: swarm\ndata: ${stamp}\n\n`);
};

fs.mkdirSync(DATA_DIR, { recursive: true });
upgradeFile();
lastTag = (readPlanRaw() && tag(readPlanRaw())) || null;
fs.watch(DATA_DIR, (_, file) => {
  const f = String(file || "");
  if (!f || f.startsWith("historial.jsonl")) {
    clearTimeout(watchHistT); watchHistT = setTimeout(() => { for (const res of clients) res.write(`event: historial\ndata: ${Date.now().toString(36)}\n\n`); }, 120);
  }
  if (!f || f.startsWith("plan.json")) {
    clearTimeout(watchPlanT); watchPlanT = setTimeout(broadcastPlan, 60);
  }
  if (!f || f.startsWith("runners.json") || f.startsWith("board.jsonl") || f.startsWith("swarm.json") || f.startsWith("debug.jsonl") || f.startsWith("chats.json")) {
    clearTimeout(watchSwarmT); watchSwarmT = setTimeout(broadcastSwarm, 80);
  }
});
chat.onChange(() => { clearTimeout(watchSwarmT); watchSwarmT = setTimeout(broadcastSwarm, 60); });
// Cuando una orquestación termina, el muro lo registra y el compositor del grupo recibe el resumen.
let noticeT = null;
const scheduleNotices = () => { clearTimeout(noticeT); noticeT = setTimeout(() => { try { chat.checkNotices(); } catch {} }, 1500); };
fs.watch(DATA_DIR, (_, file) => { if (!file || String(file).startsWith("board.jsonl")) scheduleNotices(); });
scheduleNotices();
setInterval(() => { for (const res of clients) res.write(": ping\n\n"); }, 25000);

// Cuotas en vivo mientras haya una página abierta. Cada CLI tiene su propia antigüedad máxima
// (las consultas gratuitas, cada minuto); Claude gasta una llamada mínima, así que aquí espera 15 min
// salvo que un trabajador ya la haya traído. Al escribir runners.json, fs.watch avisa a la página.
const QUOTA_POLL_MS = 60 * 1000;
let quotaPolling = false;
setInterval(() => {
  if (!clients.size || quotaPolling) return;
  const r = runners.readRunners();
  const stale = (c) => !c.quotaAt || Date.now() - Date.parse(c.quotaAt) >= (c.id === "claude" ? 15 * 60 * 1000 : QUOTA_POLL_MS);
  if (!(r.clis || []).some((c) => c.auth !== false && stale(c))) return;
  quotaPolling = true;
  runners.refreshQuotas({ only: (c) => stale(c) }).catch(() => {}).finally(() => { quotaPolling = false; });
}, QUOTA_POLL_MS).unref();

const MAX_LOG_TAIL = 256 * 1024;
const stripAnsi = (s) => String(s || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");

function listLogs(hiveId = "") {
  const dir = path.join(LOGS_DIR, hiveId);
  try {
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith(".log") && !f.endsWith("-conflict.log"))
      .map((f) => {
        const st = fs.statSync(path.join(dir, f));
        return { hiveId, cardId: f.slice(0, -4), size: st.size, updatedAt: st.mtime.toISOString() };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 30);
  } catch {
    return [];
  }
}

function readLogRange(file, offset = 0) {
  try {
    const st = fs.statSync(file);
    const size = st.size;
    if (size === 0) return { exists: true, size: 0, text: "" };
    const start = offset > 0 ? Math.min(offset, size) : Math.max(0, size - MAX_LOG_TAIL);
    const len = size - start;
    if (len <= 0) return { exists: true, size, text: "" };
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    return { exists: true, size, text: stripAnsi(buf.toString("utf8")) };
  } catch {
    return { exists: false, size: 0, text: "" };
  }
}

function queryParam(reqUrl, key) {
  const qs = String(reqUrl || "").split("?")[1] || "";
  return new URLSearchParams(qs).get(key) || "";
}

function chatsPayload() {
  const store = chat.readChats();
  const st = readSwarmState();
  const r = runners.readRunners();
  const hives = store.agents.filter(a => a.role === "brain").map(a => {
    const running = Boolean(st.running && st.hiveId === a.hiveId);
    const executors = running ? Object.values(st.workers || {}) : [];
    const active = new Set(executors.map(w => w.cardId));
    const recent = listLogs(a.hiveId).filter(l => !active.has(l.cardId));
    const tiers = runners.getTiersForGroup(r, a.hiveId);
    const tiersCount = ["alto", "medio", "bajo"].reduce((n, t) => n + (tiers[t] || []).length, 0);
    const holdsCount = activeHolds(null, { hiveId: a.hiveId }).length;
    return { id: a.hiveId, brainId: a.id, name: a.name, config: a.config, running, executors, recent, tiersCount, holdsCount };
  });
  return { agents: store.agents, consults: store.agents.filter(a => a.role === "consult"), hives };
}

function swarmPayload(requestedHiveId = "") {
  const chats = chatsPayload();
  const r = runners.readRunners();
  const st = readSwarmState();
  const hiveIds = new Set(chats.hives.map(h => h.id));
  const hiveId = requestedHiveId && hiveIds.has(requestedHiveId)
    ? requestedHiveId
    : (st.running && st.hiveId && hiveIds.has(st.hiveId) ? st.hiveId : chats.hives[0]?.id || "");
  const effectiveTiers = runners.getTiersForGroup(r, hiveId);
  const effectiveClassified = runners.isClassifiedForGroup(r, hiveId);
  const dbg = readDebug({ limit: 0, hiveId });
  // Cuota de cada modelo conocido (no solo los clasificados): la usa también el selector del chat.
  const quotaBySpec = {};
  const specs = new Set(["alto", "medio", "bajo"].flatMap((t) => effectiveTiers[t] || []));
  for (const c of r.clis || []) for (const m of c.models || []) specs.add(`${c.id}:${m}`);
  for (const spec of specs) {
    const q = runners.quotaForSpec(r, spec);
    if (q) quotaBySpec[spec] = { remainingPct: q.remainingPct, window: q.window || "", group: q.group || "", resetAt: q.resetAt || "", ...(q.payAsYouGo ? { payAsYouGo: true } : {}), ...(q.learned ? { learned: true } : {}) };
  }
  return {
    hiveId,
    runners: { ...r, tiers: effectiveTiers, classified: effectiveClassified },
    quotaBySpec,
    quotaSummary: runners.quotaSummary(r),
    unclassified: runners.unclassifiedReport(r, { hiveId }),
    board: readBoard({ limit: 80, hiveId }),
    holds: activeHolds(null, { hiveId }),
    state: st,
    logs: hiveId ? listLogs(hiveId) : listLogs(),
    chats,
    debug: { stats: summarizeDebug(dbg), events: dbg.slice(-60) },
  };
}

http
  .createServer(async (req, res) => {
    const url = req.url.split("?")[0];

    if (url === "/api/addons/rc" || url === "/api/addons/rc/environments")
      return require("./addons/rc")(req, res, { send, readBody, PORT });
    if (url === "/addons/rc-local.js" || url === "/addons/settings.js" || url === "/addons/settings.css") {
      const type = url.endsWith(".css") ? "text/css" : "text/javascript";
      return fs.readFile(path.join(ROOT, url), (err, buf) =>
        err ? send(res, 404, "No encontrado") : send(res, 200, buf, type + "; charset=utf-8"));
    }

    if (url === "/api/instance" && req.method === "GET")
      return send(res, 200, crypto.createHash("sha256").update(ROOT).digest("hex"));

    if (url === "/api/plan" && req.method === "GET") {
      upgradeFile();
      const txt = readPlanRaw();
      return txt == null ? send(res, 404, "{}", "application/json") : send(res, 200, txt, "application/json", { ETag: tag(txt) });
    }

    if (url === "/api/plan" && req.method === "PUT") {
      const t0 = Date.now();
      try {
        const body = await readBody(req);
        let obj;
        try { obj = JSON.parse(body); migrate(obj); } catch {
          logDebug({ src: "http", op: "PUT /api/plan", ok: false, ms: Date.now() - t0, error: "JSON inválido" });
          return send(res, 400, "JSON inválido");
        }
        const cols = Array.isArray(obj.columns) ? new Set(obj.columns.map((c) => c && c.id)) : null;
        const bad = !cols || !cols.size || !Array.isArray(obj.cards) || !Array.isArray(obj.flows || []) || !Array.isArray(obj.decisions)
          || obj.cards.some((c) => !c || !c.id || !cols.has(c.col));
        if (bad) {
          logDebug({ src: "http", op: "PUT /api/plan", ok: false, ms: Date.now() - t0, error: "estructura inválida" });
          return send(res, 400, "Plan con estructura inválida; no se guarda.");
        }

        const ifMatch = req.headers["if-match"];
        const out = withLock(() => {
          const cur = readPlanRaw();
          if (cur != null && ifMatch && ifMatch !== tag(cur)) {
            return { conflict: true, etag: tag(cur), plan: JSON.parse(cur) };
          }
          const json = writePlanAtomic(obj);
          return { conflict: false, etag: tag(json) };
        });
        if (out.conflict) {
          logDebug({ src: "http", op: "PUT /api/plan", ok: false, ms: Date.now() - t0, lockWaitMs: getLastLockWaitMs(), error: "409 ETag conflict" });
          return send(res, 409, JSON.stringify({ etag: out.etag, plan: out.plan }), "application/json");
        }
        lastTag = out.etag;
        logDebug({ src: "http", op: "PUT /api/plan", ok: true, ms: Date.now() - t0, lockWaitMs: getLastLockWaitMs(), meta: { cards: obj.cards.length } });
        for (const c of clients) c.write(`data: ${lastTag}\n\n`);
        return send(res, 200, JSON.stringify({ etag: lastTag }), "application/json");
      } catch (err) {
        logDebug({ src: "http", op: "PUT /api/plan", ok: false, ms: Date.now() - t0, error: err.message });
        return send(res, 500, err.message || "Error al guardar");
      }
    }

    /* ---------- Historial de cambios hechos desde General ---------- */
    if (url === "/api/historial" && req.method === "GET") {
      const limit = Math.min(2000, Math.max(1, Number(queryParam(req.url, "limit")) || 400));
      return send(res, 200, JSON.stringify({ git: history.isGit(), entries: history.readHistory({ limit }) }), "application/json");
    }

    /* ---------- API Debug y tiempos ---------- */
    if (url === "/api/debug" && req.method === "GET") {
      const hiveId = queryParam(req.url, "grupo");
      const entries = readDebug({ limit: 0, hiveId });
      return send(res, 200, JSON.stringify({ stats: summarizeDebug(entries), events: entries.slice(-120) }), "application/json");
    }
    if (url === "/api/debug" && req.method === "DELETE") {
      const hiveId = queryParam(req.url, "grupo");
      clearDebug({ hiveId });
      broadcastSwarm();
      return send(res, 200, JSON.stringify({ cleared: true }), "application/json");
    }

    /* ---------- API Orquestación ---------- */
    if (url === "/api/swarm" && req.method === "GET") {
      return send(res, 200, JSON.stringify(swarmPayload(queryParam(req.url, "grupo"))), "application/json");
    }

    if (url === "/api/swarm/scan" && req.method === "POST") {
      try {
        const hiveId = queryParam(req.url, "grupo");
        await runners.scan();
        broadcastSwarm();
        return send(res, 200, JSON.stringify(swarmPayload(hiveId)), "application/json");
      } catch (err) {
        return send(res, 500, err.message || "No se pudo escanear");
      }
    }

    if (url === "/api/swarm/rank" && req.method === "POST") {
      try {
        const bodyTxt = await readBody(req, 1e5);
        const body = bodyTxt ? JSON.parse(bodyTxt) : {};
        const hiveId = String(body?.hiveId || queryParam(req.url, "grupo") || "").trim();
        const result = await runners.rankFromLeaderboard({ hiveId });
        broadcastSwarm();
        return send(res, 200, JSON.stringify({ ...swarmPayload(hiveId), rankResult: { matched: result.matched, unmatched: result.unmatched.length, leader: result.leader } }), "application/json");
      } catch (err) {
        return send(res, 502, err.message || "No se pudo consultar el ranking de Artificial Analysis");
      }
    }

    if (url === "/api/swarm/quota" && req.method === "POST") {
      try {
        const hiveId = queryParam(req.url, "grupo");
        await runners.refreshQuotas({ force: true });
        broadcastSwarm();
        return send(res, 200, JSON.stringify(swarmPayload(hiveId)), "application/json");
      } catch (err) {
        return send(res, 500, err.message || "No se pudieron consultar las cuotas");
      }
    }

    if (url === "/api/swarm/tiers" && req.method === "PUT") {
      try {
        const data = JSON.parse(await readBody(req, 5e5)) || {};
        const hiveId = String(data.hiveId || queryParam(req.url, "grupo") || "").trim();
        runners.setAllTiers(data.tiers || data, { hiveId });
        broadcastSwarm();
        return send(res, 200, JSON.stringify(swarmPayload(hiveId)), "application/json");
      } catch (err) {
        return send(res, 400, err.message || "Tiers inválidos");
      }
    }

    if (url === "/api/swarm/ready" && req.method === "POST") {
      try {
        const data = JSON.parse(await readBody(req, 1e5)) || {};
        if (!data?.spec) return send(res, 400, "Falta spec");
        const hiveId = String(data.hiveId || queryParam(req.url, "grupo") || "").trim();
        runners.markReady(data.spec);
        broadcastSwarm();
        return send(res, 200, JSON.stringify(swarmPayload(hiveId)), "application/json");
      } catch (err) {
        return send(res, 400, err.message || "Error al reactivar runner");
      }
    }

    if (url === "/api/swarm/post" && req.method === "POST") {
      try {
        const data = JSON.parse(await readBody(req, 1e5)) || {};
        const kind = BOARD_KINDS.has(data?.kind) ? data.kind : "info";
        const msg = String(data?.msg || "").trim();
        const hiveId = String(data?.hiveId || queryParam(req.url, "grupo") || "").trim();
        if (!msg && kind !== "unhold") return send(res, 400, "Escribe un mensaje");
        appendBoard({ kind, card: String(data?.card || "").trim(), hiveId, agent: "usuario", msg: msg || "Pausa levantada" });
        broadcastSwarm();
        return send(res, 200, JSON.stringify(swarmPayload(hiveId)), "application/json");
      } catch (err) {
        return send(res, 400, err.message || "No se pudo publicar");
      }
    }

    if (url === "/api/swarm/start" && req.method === "POST") {
      try {
        const st = readSwarmState();
        if (st.running) return send(res, 409, "Ya hay una ejecución de orquestación en curso.");
        const opts = JSON.parse((await readBody(req, 1e5)) || "{}");
        const hives = chatsPayload().hives;
        if (opts.hiveId && !hives.some(h => h.id === opts.hiveId)) return send(res, 400, "Grupo de orquestación desconocido.");
        if (!opts.hiveId && hives.length > 1) return send(res, 400, "Elige un grupo de orquestación.");
        const created = !opts.hiveId && !hives.length ? chat.createAgent({ role: "brain" }) : null;
        const hiveId = opts.hiveId || hives[0]?.id || created.hiveId;
        const r = runners.readRunners();
        if (!runners.isClassifiedForGroup(r, hiveId)) {
          return send(res, 400, "Clasifica primero los modelos de este grupo (pulsa Ordenar por ranking o asigna un nivel).");
        }
        const hiveObj = hives.find(h => h.id === hiveId);
        if (hiveObj) {
          chat.updateAgent(hiveObj.brainId, {
            config: {
              plan: opts.plan || "",
              maxParallel: opts.maxParallel || 3,
              testCmd: opts.testCmd || "",
            },
          });
        }
        const args = [path.join(ROOT, "swarm.js"), "--grupo", hiveId];
        if (opts.plan) args.push("--plan", String(opts.plan));
        if (opts.maxParallel) args.push("--max", String(opts.maxParallel));
        if (opts.timeoutMin) args.push("--timeout", String(opts.timeoutMin));
        if (opts.testCmd) args.push("--test", String(opts.testCmd));
        if (opts.allowUnscoped) args.push("--allow-unscoped");
        const outDir = path.join(LOGS_DIR, hiveId);
        fs.mkdirSync(outDir, { recursive: true });
        const out = fs.openSync(path.join(outDir, "swarm.out"), "a");
        const child = spawn(process.execPath, args, { cwd: path.resolve(ROOT, ".."), detached: true, stdio: ["ignore", out, out] });
        fs.closeSync(out);
        child.unref();
        setTimeout(broadcastSwarm, 250);
        return send(res, 202, JSON.stringify({ started: true, pid: child.pid, hiveId }), "application/json");
      } catch (err) {
        return send(res, 500, err.message || "No se pudo iniciar la orquestación");
      }
    }

    if (url === "/api/swarm/stop" && req.method === "POST") {
      const st = readSwarmState();
      const hiveId = queryParam(req.url, "grupo");
      if (hiveId && hiveId !== st.hiveId) return send(res, 409, "Este grupo ya no está en ejecución.");
      if (!st.running || !st.pid) return send(res, 200, JSON.stringify({ stopped: true }), "application/json");
      try { process.kill(st.pid, "SIGTERM"); } catch {}
      setTimeout(broadcastSwarm, 300);
      return send(res, 200, JSON.stringify({ stopped: true }), "application/json");
    }

    /* ---------- Logs en vivo por agente (modal Terminal) ---------- */
    const logStreamM = url.match(/^\/api\/swarm\/logs\/([\w-]+)\/stream$/);
    if (logStreamM && req.method === "GET") {
      const cardId = logStreamM[1];
      const hiveId = new URLSearchParams(req.url.split("?")[1]).get("grupo") || "";
      if (hiveId && !/^a\d+-\d+$/.test(hiveId)) return send(res, 400, "Grupo inválido.");
      const file = path.join(LOGS_DIR, hiveId, `${cardId}.log`);
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      const init = readLogRange(file, 0);
      let pos = init.size;
      const workerInfo = () => {
        const st = readSwarmState();
        const w = st.running && (st.hiveId || "") === hiveId && st.workers ? st.workers[cardId] : null;
        return { active: Boolean(w), runner: w?.runner || "", stage: w?.stage || "", title: w?.title || "" };
      };
      res.write(`event: init\ndata: ${JSON.stringify({ cardId, ...init, ...workerInfo() })}\n\n`);
      let lastActive = workerInfo().active;
      const iv = setInterval(() => {
        const chunk = readLogRange(file, pos);
        const info = workerInfo();
        if (chunk.size < pos) {
          // Archivo truncado o recreado
          const fresh = readLogRange(file, 0);
          pos = fresh.size;
          res.write(`event: init\ndata: ${JSON.stringify({ cardId, ...fresh, ...info })}\n\n`);
          lastActive = info.active;
          return;
        }
        if (chunk.text) {
          pos = chunk.size;
          res.write(`event: chunk\ndata: ${JSON.stringify({ text: chunk.text, size: chunk.size, ...info })}\n\n`);
        } else if (info.active !== lastActive) {
          res.write(`event: status\ndata: ${JSON.stringify(info)}\n\n`);
        }
        lastActive = info.active;
      }, 350);
      const ping = setInterval(() => res.write(": ping\n\n"), 20000);
      req.on("close", () => { clearInterval(iv); clearInterval(ping); });
      return;
    }

    const logGetM = url.match(/^\/api\/swarm\/logs\/([\w-]+)$/);
    if (logGetM && req.method === "GET") {
      const cardId = logGetM[1];
      const hiveId = new URLSearchParams(req.url.split("?")[1]).get("grupo") || "";
      if (hiveId && !/^a\d+-\d+$/.test(hiveId)) return send(res, 400, "Grupo inválido.");
      const file = path.join(LOGS_DIR, hiveId, `${cardId}.log`);
      const st = readSwarmState();
      const w = st.running && (st.hiveId || "") === hiveId && st.workers ? st.workers[cardId] : null;
      return send(res, 200, JSON.stringify({ cardId, ...readLogRange(file, 0), active: Boolean(w), runner: w?.runner || "", stage: w?.stage || "" }), "application/json");
    }

    /* ---------- API Chats (General y Orquestación) ---------- */
    if (url === "/api/chats" && req.method === "GET") {
      return send(res, 200, JSON.stringify(chatsPayload()), "application/json");
    }
    if (url === "/api/chats" && req.method === "POST") {
      try {
        const data = JSON.parse((await readBody(req, 1e5)) || "{}");
        if (data.projectDir && data.projectDir !== __dirname) throw new Error("El puerto corresponde a otro proyecto. Revisa PORT.");
        const agent = chat.createAgent(data);
        return send(res, 201, JSON.stringify({ agent, chats: chatsPayload() }), "application/json");
      } catch (err) {
        return send(res, 400, err.message || "No se pudo crear el agente");
      }
    }

    const chatStreamM = url.match(/^\/api\/chats\/([\w-]+)\/stream$/);
    if (chatStreamM && req.method === "GET") {
      const agentId = chatStreamM[1];
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(`event: ready\ndata: ${JSON.stringify({ agentId })}\n\n`);
      const unsub = chat.subscribe(agentId, (ev) => {
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      });
      const ping = setInterval(() => res.write(": ping\n\n"), 20000);
      req.on("close", () => { unsub(); clearInterval(ping); });
      return;
    }

    const chatActM = url.match(/^\/api\/chats\/([\w-]+)\/(send|stop|resend|queue|orchestrate|demote)$/);
    if (chatActM && req.method === "POST") {
      const [, agentId, act] = chatActM;
      try {
        if (act === "send") {
          const data = JSON.parse((await readBody(req, 5e5)) || "{}");
          const out = chat.postMessage(agentId, { text: data.text, files: data.files });
          return send(res, 202, JSON.stringify({ ...out, chats: chatsPayload() }), "application/json");
        }
        if (act === "resend") {
          chat.resendMessage(agentId, JSON.parse((await readBody(req, 5e5)) || "{}"));
          return send(res, 202, JSON.stringify({ chats: chatsPayload() }), "application/json");
        }
        if (act === "queue") {
          const { action, itemId, text, files } = JSON.parse((await readBody(req, 5e5)) || "{}");
          if (action === "edit") chat.editQueued(agentId, itemId, { text, files });
          else if (action === "remove") chat.removeQueued(agentId, itemId);
          else if (action === "send") chat.sendQueuedNow(agentId, itemId);
          else throw new Error("Acción de cola desconocida.");
          return send(res, 200, JSON.stringify({ chats: chatsPayload() }), "application/json");
        }
        if (act === "stop") {
          chat.stopTurn(agentId);
          return send(res, 200, JSON.stringify({ stopped: true, chats: chatsPayload() }), "application/json");
        }
        if (act === "orchestrate") {
          const data = JSON.parse((await readBody(req, 1e5)) || "{}");
          const agent = chat.updateAgent(agentId, { role: "brain" });
          if (data.prompt) chat.sendMessage(agentId, { text: data.prompt });
          return send(res, 200, JSON.stringify({ agent, chats: chatsPayload() }), "application/json");
        }
        if (act === "demote") {
          chat.updateAgent(agentId, { role: "consult" });
          return send(res, 200, JSON.stringify({ chats: chatsPayload() }), "application/json");
        }
      } catch (err) {
        return send(res, 400, err.message || "Error en la operación del agente");
      }
    }

    const chatIdM = url.match(/^\/api\/chats\/([\w-]+)$/);
    if (chatIdM && req.method === "PATCH") {
      try {
        const data = JSON.parse((await readBody(req, 1e5)) || "{}");
        const agent = chat.updateAgent(chatIdM[1], data);
        return send(res, 200, JSON.stringify({ agent, chats: chatsPayload() }), "application/json");
      } catch (err) {
        return send(res, 400, err.message || "No se pudo actualizar el agente");
      }
    }
    if (chatIdM && req.method === "DELETE") {
      try { chat.deleteAgent(chatIdM[1], Object.fromEntries(new URLSearchParams(req.url.split("?")[1]))); } catch (err) { return send(res, 409, err.message); }
      return send(res, 200, JSON.stringify({ chats: chatsPayload() }), "application/json");
    }

    /* Adjuntos del chat de agentes (imágenes, PDF, código y texto) */
    const cfm = url.match(/^\/chat-files\/([\w.-]+)$/);
    if (cfm && req.method === "GET") {
      const type = chat.CHAT_FILE_TYPES[path.extname(cfm[1]).slice(1).toLowerCase()];
      if (!type) return send(res, 404, "No encontrado");
      fs.readFile(path.join(chat.CHAT_FILES_DIR, cfm[1]), (err, buf) => {
        if (err) return send(res, 404, "No encontrado");
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
        res.end(buf);
      });
      return;
    }
    if (url === "/api/chat-files" && req.method === "POST") {
      const orig = decodeURIComponent((req.url.split("?")[1] || "").replace(/^name=/, "")) || "archivo.txt";
      const chunks = []; let size = 0, tooBig = false;
      req.on("data", (c) => { size += c.length; if (size > chat.MAX_CHAT_FILE) { tooBig = true; chunks.length = 0; } else if (!tooBig) chunks.push(c); });
      req.on("end", () => {
        if (tooBig) return send(res, 413, "Archivo demasiado grande (máx. 20 MB).");
        try {
          const saved = chat.saveChatFile(orig, Buffer.concat(chunks));
          send(res, 200, JSON.stringify(saved), "application/json");
        } catch (err) {
          send(res, 415, err.message || "Tipo de archivo no permitido.");
        }
      });
      return;
    }

    if (url === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(`data: ${lastTag}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (url === "/" || url === "/index.html") {
      fs.readFile(path.join(ROOT, "index.html"), (err, buf) =>
        err ? send(res, 500, "Falta index.html") : send(res, 200, buf, "text/html; charset=utf-8")
      );
      return;
    }

    /* Adjuntos de las tarjetas: data/files/<nombre> */
    const fm = url.match(/^\/files\/([\w.-]+)$/);
    if (fm && req.method === "GET") {
      const type = FILE_TYPES[path.extname(fm[1]).slice(1).toLowerCase()];
      if (!type) return send(res, 404, "No encontrado");
      fs.readFile(path.join(FILES, fm[1]), (err, buf) => {
        if (err) return send(res, 404, "No encontrado");
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
        res.end(buf);
      });
      return;
    }
    if (url === "/api/files" && req.method === "POST") {
      const orig = decodeURIComponent((req.url.split("?")[1] || "").replace(/^name=/, "")) || "captura.png";
      const ext = path.extname(orig).slice(1).toLowerCase() || (req.headers["content-type"] || "").split("/")[1];
      if (!FILE_TYPES[ext]) return send(res, 415, "Solo imágenes (png, jpg, gif, webp, avif) o PDF.");
      const chunks = []; let size = 0, tooBig = false;
      req.on("data", (c) => { size += c.length; if (size > MAX_FILE) { tooBig = true; chunks.length = 0; } else if (!tooBig) chunks.push(c); });
      req.on("end", () => {
        if (tooBig) return send(res, 413, "Archivo demasiado grande (máx. 20 MB).");
        const file = fileName(orig, ext);
        fs.mkdirSync(FILES, { recursive: true });
        fs.writeFileSync(path.join(FILES, file), Buffer.concat(chunks));
        send(res, 200, JSON.stringify({ file, name: path.basename(orig) }), "application/json");
      });
      return;
    }
    if (fm && req.method === "DELETE") {
      fs.rm(path.join(FILES, fm[1]), { force: true }, () => send(res, 204, ""));
      return;
    }

    const m = url.match(/^\/vendor\/([\w./-]+\.(js|css|woff2|svg))$/);
    if (m && !m[1].includes("..")) {
      const full = path.resolve(ROOT, "vendor", m[1]);
      if (!full.startsWith(path.resolve(ROOT, "vendor") + path.sep)) return send(res, 403, "Prohibido");
      fs.readFile(full, (err, buf) => {
        if (err) return send(res, 404, "No encontrado");
        const mime = { js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", woff2: "font/woff2", svg: "image/svg+xml" };
        res.writeHead(200, { "Content-Type": mime[m[2]] || "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable" });
        res.end(buf);
      });
      return;
    }

    send(res, 404, "No encontrado");
  })
  .listen(PORT, process.argv.includes("--local") ? "127.0.0.1" : undefined, () => {
    console.log(`Planner → http://localhost:${PORT}`);
    if (process.send) process.send("ready");
  });
