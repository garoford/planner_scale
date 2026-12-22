// Almacenamiento compartido y seguro para múltiples agentes en paralelo.
// Sin dependencias: lock atómico de archivo para plan.json, muro append-only (board.jsonl)
// y utilidades de scope (single-owner) para evitar colisiones entre tarjetas.
const fs = require("fs");
const path = require("path");
const { migrate } = require("./migrate");

const DATA_DIR = path.join(__dirname, "data");
const PLAN_FILE = path.join(DATA_DIR, "plan.json");
const LOCK_FILE = path.join(DATA_DIR, ".lock");
const BOARD_FILE = path.join(DATA_DIR, "board.jsonl");
const DEBUG_FILE = path.join(DATA_DIR, "debug.jsonl");
const DEBUG_MAX_BYTES = 5 * 1024 * 1024;
const SWARM_FILE = path.join(DATA_DIR, "swarm.json");
const LOGS_DIR = path.join(DATA_DIR, "logs");
const WORKTREES_DIR = path.join(DATA_DIR, ".worktrees");

const BOARD_KINDS = new Set(["info", "contract", "discovery", "hold", "unhold", "merge", "quota", "error"]);
const TIERS = ["alto", "medio", "bajo"];
const EFFORTS = ["bajo", "medio", "alto", "max"];
const EFFORT_ALIAS = { low: "bajo", bajo: "bajo", medium: "medio", med: "medio", medio: "medio", high: "alto", alto: "alto", xhigh: "max", max: "max", maximo: "max", máximo: "max" };
const normEffort = (v) => {
  const s = String(v || "").trim().toLowerCase();
  if (!s) return "";
  return EFFORT_ALIAS[s] || null;
};

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, Math.max(1, ms));

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Lock atómico con recuperación de locks viejos (si un proceso murió sin soltarlo).
// Expone lockWaitMs para medir contención en el log de debug.
let lastLockWaitMs = 0;
const getLastLockWaitMs = () => lastLockWaitMs;

function withLock(fn, { timeoutMs = 6000, staleMs = 30000 } = {}) {
  ensureDataDir();
  const waitStart = Date.now();
  const deadline = waitStart + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(LOCK_FILE);
        let ownerDead = false;
        try {
          const info = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
          if (info && Number.isInteger(info.pid) && info.pid !== process.pid) {
            try { process.kill(info.pid, 0); } catch (e) { if (e.code === "ESRCH") ownerDead = true; }
          }
        } catch {}
        if (ownerDead || Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(LOCK_FILE, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        lastLockWaitMs = Date.now() - waitStart;
        throw new Error("No se pudo obtener el lock de plan/data/.lock (otro proceso bloqueado).");
      }
      sleepSync(20 + Math.floor(Math.random() * 25));
    }
  }
  lastLockWaitMs = Date.now() - waitStart;
  try {
    return fn();
  } finally {
    try { fs.rmSync(LOCK_FILE, { force: true }); } catch {}
  }
}

function readPlanRaw() {
  try { return fs.readFileSync(PLAN_FILE, "utf8"); } catch { return null; }
}

function readPlan() {
  const txt = readPlanRaw();
  if (txt == null) return null;
  const obj = JSON.parse(txt);
  const migrated = migrate(obj);
  obj.cards ||= []; obj.flows ||= []; obj.phases ||= []; obj.areas ||= []; obj.columns ||= []; obj.decisions ||= [];
  obj.flows.forEach((f) => (f.cards ||= []));
  return { plan: obj, migrated };
}

function writePlanAtomic(obj) {
  ensureDataDir();
  obj.updated = new Date().toISOString();
  const json = JSON.stringify(obj, null, 2);
  const tmp = `${PLAN_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, json);
  fs.renameSync(tmp, PLAN_FILE);
  return json;
}

function updatePlan(mutator) {
  return withLock(() => {
    const res = readPlan();
    if (!res) throw new Error("Falta plan/data/plan.json");
    const out = mutator(res.plan);
    writePlanAtomic(res.plan);
    return { plan: res.plan, result: out };
  });
}

/* ---------- Muro append-only (board.jsonl) ---------- */
function appendBoard({ kind = "info", card = "", agent = "", runner = "", msg = "", hiveId = "", wait = null }) {
  ensureDataDir();
  const k = BOARD_KINDS.has(kind) ? kind : "info";
  const gid = String(hiveId || process.env.PLANNER_HIVE || "").trim();
  const entry = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    ts: new Date().toISOString(),
    kind: k,
    ...(gid ? { hiveId: gid } : {}),
    ...(card ? { card } : {}),
    ...(agent ? { agent } : {}),
    ...(runner ? { runner } : {}),
    msg: String(msg || "").trim(),
    ...(wait ? { wait } : {}),
  };
  fs.appendFileSync(BOARD_FILE, JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

function readBoard({ limit = 80, card = "", kind = "", hiveId = "" } = {}) {
  let raw = "";
  try { raw = fs.readFileSync(BOARD_FILE, "utf8"); } catch { return []; }
  const gid = String(hiveId || "").trim();
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (gid && e.hiveId !== gid) continue;
      if (card && e.card !== card) continue;
      if (kind && e.kind !== kind) continue;
      out.push(e);
    } catch {}
  }
  return limit > 0 ? out.slice(-limit) : out;
}

// Holds activos: un hold sigue activo hasta que llegue un unhold posterior para el mismo target ("*" o cardId).
function activeHolds(entries = null, { hiveId = "" } = {}) {
  const list = entries || readBoard({ limit: 0, hiveId });
  const map = new Map();
  for (const e of list) {
    const key = e.card || "*";
    if (e.kind === "hold") map.set(key, e);
    else if (e.kind === "unhold") {
      if (key === "*") map.clear();
      else map.delete(key);
    }
  }
  return [...map.values()];
}

function deleteGroupBoard(hiveId) {
  const gid = String(hiveId || "").trim();
  if (!gid) return;
  try {
    const raw = fs.readFileSync(BOARD_FILE, "utf8");
    const kept = raw.split("\n").filter((line) => {
      if (!line.trim()) return false;
      try { return JSON.parse(line).hiveId !== gid; } catch { return true; }
    });
    fs.writeFileSync(BOARD_FILE, kept.length ? kept.join("\n") + "\n" : "", "utf8");
  } catch {}
}

/* ---------- Log de debug y tiempos (debug.jsonl) ---------- */
function rotateDebugIfNeeded() {
  try {
    const st = fs.statSync(DEBUG_FILE);
    if (st.size >= DEBUG_MAX_BYTES) {
      fs.renameSync(DEBUG_FILE, path.join(DATA_DIR, "debug.prev.jsonl"));
    }
  } catch {}
}

function logDebug(ev = {}) {
  if (process.env.PLANNER_NO_DEBUG === "1") return null;
  try {
    ensureDataDir();
    rotateDebugIfNeeded();
    const gid = String(ev.hiveId || process.env.PLANNER_HIVE || "").trim();
    const entry = {
      ts: new Date().toISOString(),
      pid: process.pid,
      src: ev.src || "cli",
      op: ev.op || "",
      ok: ev.ok !== false,
      ms: Math.max(0, Math.round(Number(ev.ms) || 0)),
      ...(gid ? { hiveId: gid } : {}),
      ...(ev.lockWaitMs ? { lockWaitMs: Math.round(ev.lockWaitMs) } : {}),
      ...(ev.card ? { card: ev.card } : {}),
      ...(ev.runner ? { runner: ev.runner } : {}),
      ...(ev.tier ? { tier: ev.tier } : {}),
      ...(ev.args ? { args: ev.args } : {}),
      ...(ev.error ? { error: String(ev.error).slice(0, 400) } : {}),
      ...(ev.meta && Object.keys(ev.meta).length ? { meta: ev.meta } : {}),
    };
    fs.appendFileSync(DEBUG_FILE, JSON.stringify(entry) + "\n", "utf8");
    return entry;
  } catch {
    return null;
  }
}

function readDebug({ limit = 100, src = "", op = "", card = "", hiveId = "", onlyErrors = false } = {}) {
  let raw = "";
  try { raw = fs.readFileSync(DEBUG_FILE, "utf8"); } catch { return []; }
  const gid = String(hiveId || "").trim();
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (gid && e.hiveId !== gid) continue;
      if (src && e.src !== src) continue;
      if (op && e.op !== op) continue;
      if (card && e.card !== card) continue;
      if (onlyErrors && e.ok !== false) continue;
      out.push(e);
    } catch {}
  }
  return limit > 0 ? out.slice(-limit) : out;
}

function clearDebug({ hiveId = "" } = {}) {
  const gid = String(hiveId || "").trim();
  if (!gid) {
    try { fs.rmSync(DEBUG_FILE, { force: true }); } catch {}
    return;
  }
  try {
    const raw = fs.readFileSync(DEBUG_FILE, "utf8");
    const kept = raw.split("\n").filter((line) => {
      if (!line.trim()) return false;
      try { return JSON.parse(line).hiveId !== gid; } catch { return true; }
    });
    fs.writeFileSync(DEBUG_FILE, kept.length ? kept.join("\n") + "\n" : "", "utf8");
  } catch {}
}

function summarizeDebug(entries = null) {
  const list = entries || readDebug({ limit: 0 });
  const byOp = new Map();
  const byCard = new Map();
  const byRunner = new Map();
  let totalErrors = 0, maxLockWaitMs = 0, totalMs = 0;

  // Calcula también tiempos entre comandos CLI consecutivos (tiempo pensando/programando)
  let prevCliTs = null;
  const cliGaps = [];

  for (const e of list) {
    const ms = Number(e.ms) || 0;
    totalMs += ms;
    if (e.ok === false) totalErrors++;
    if ((e.lockWaitMs || 0) > maxLockWaitMs) maxLockWaitMs = e.lockWaitMs;

    if (e.src === "cli") {
      const t = Date.parse(e.ts);
      if (prevCliTs && t > prevCliTs && t - prevCliTs < 30 * 60 * 1000) cliGaps.push(t - prevCliTs);
      prevCliTs = t;
    }

    const opKey = `${e.src}:${e.op || "?"}`;
    const o = byOp.get(opKey) || { key: opKey, count: 0, errors: 0, totalMs: 0, maxMs: 0, values: [] };
    o.count++; if (e.ok === false) o.errors++; o.totalMs += ms; if (ms > o.maxMs) o.maxMs = ms; o.values.push(ms);
    byOp.set(opKey, o);

    if (e.card) {
      const c = byCard.get(e.card) || { card: e.card, events: 0, errors: 0, totalMs: 0, workerMs: 0, mergeMs: 0, firstTs: e.ts, lastTs: e.ts };
      c.events++; if (e.ok === false) c.errors++; c.totalMs += ms;
      if (e.src === "swarm" && e.op === "worker_run") c.workerMs += ms;
      if (e.src === "swarm" && (e.op === "merge" || e.op === "rebase")) c.mergeMs += ms;
      c.lastTs = e.ts;
      byCard.set(e.card, c);
    }

    if (e.runner) {
      const r = byRunner.get(e.runner) || { runner: e.runner, runs: 0, errors: 0, quotaErrors: 0, totalMs: 0 };
      r.runs++; if (e.ok === false) r.errors++; if (e.meta?.quota) r.quotaErrors++; r.totalMs += ms;
      byRunner.set(e.runner, r);
    }
  }

  const p95 = (arr) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
  };

  const ops = [...byOp.values()]
    .map((o) => ({ key: o.key, count: o.count, errors: o.errors, avgMs: Math.round(o.totalMs / o.count), p95Ms: p95(o.values), maxMs: o.maxMs, totalMs: o.totalMs }))
    .sort((a, b) => b.totalMs - a.totalMs);

  const cards = [...byCard.values()]
    .map((c) => ({ ...c, wallMs: Math.max(0, Date.parse(c.lastTs) - Date.parse(c.firstTs)) }))
    .sort((a, b) => b.wallMs - a.wallMs);

  const runnersArr = [...byRunner.values()]
    .map((r) => ({ ...r, avgMs: Math.round(r.totalMs / r.runs) }))
    .sort((a, b) => b.totalMs - a.totalMs);

  const slowest = [...list].sort((a, b) => (b.ms || 0) - (a.ms || 0)).slice(0, 8);
  const recentErrors = list.filter((e) => e.ok === false).slice(-10);
  const avgGapMs = cliGaps.length ? Math.round(cliGaps.reduce((a, b) => a + b, 0) / cliGaps.length) : 0;

  return {
    totalEvents: list.length,
    totalErrors,
    totalMs,
    maxLockWaitMs,
    avgCliGapMs: avgGapMs,
    ops,
    cards,
    runners: runnersArr,
    slowest,
    recentErrors,
  };
}

/* ---------- Estado de ejecución de la colmena (swarm.json) ---------- */
function readSwarmState() {
  try {
    const st = JSON.parse(fs.readFileSync(SWARM_FILE, "utf8"));
    if (st.running && st.pid) {
      let alive = false;
      try { process.kill(st.pid, 0); alive = true; } catch {}
      if (!alive) { st.running = false; st.stale = true; }
    }
    return st;
  } catch {
    return { running: false, pid: null, workers: {}, queue: [], stats: { completed: 0, failed: 0, retried: 0 } };
  }
}

function writeSwarmState(st) {
  ensureDataDir();
  const tmp = `${SWARM_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...st, updatedAt: new Date().toISOString() }, null, 2));
  fs.renameSync(tmp, SWARM_FILE);
}

/* ---------- Single-Owner Scope Matching ---------- */
function normScopeItem(s) {
  let x = String(s || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
  if (!x || x === "." || x === "*" || x === "**" || x === "**/*") return "*";
  x = x.replace(/\/\*\*(\/\*)?$/, "").replace(/\/\*$/, "").replace(/\/$/, "");
  return x || "*";
}

function pathsOverlap(a, b) {
  const na = normScopeItem(a), nb = normScopeItem(b);
  if (na === "*" || nb === "*") return true;
  if (na === nb) return true;
  // Prefijo de carpeta: src/auth solapa con src/auth/login.js pero NO con src/auth2
  if (na.startsWith(nb + "/") || nb.startsWith(na + "/")) return true;
  // Globs con * dentro de un segmento: si comparten prefijo antes del primer *
  if (na.includes("*") || nb.includes("*")) {
    const pa = na.split("*")[0].replace(/\/$/, "");
    const pb = nb.split("*")[0].replace(/\/$/, "");
    if (!pa || !pb) return true;
    if (pa === pb || pa.startsWith(pb + "/") || pb.startsWith(pa + "/")) return true;
  }
  return false;
}

function scopesOverlap(scopeA, scopeB, { allowUnscoped = false } = {}) {
  const a = Array.isArray(scopeA) ? scopeA.filter(Boolean) : [];
  const b = Array.isArray(scopeB) ? scopeB.filter(Boolean) : [];
  if (!a.length || !b.length) return !allowUnscoped;
  for (const x of a) for (const y of b) if (pathsOverlap(x, y)) return true;
  return false;
}

function hasCycle(cards) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const state = new Map(); // 1=visiting, 2=done
  const cycles = [];
  function dfs(id, stack) {
    state.set(id, 1);
    const c = byId.get(id);
    for (const dep of (c && Array.isArray(c.depends) ? c.depends : [])) {
      if (!byId.has(dep)) continue;
      if (state.get(dep) === 1) { cycles.push(`${id} -> ${dep}`); continue; }
      if (!state.get(dep)) dfs(dep, [...stack, dep]);
    }
    state.set(id, 2);
  }
  for (const c of cards) if (!state.get(c.id)) dfs(c.id, [c.id]);
  return cycles;
}

module.exports = {
  DATA_DIR, PLAN_FILE, LOCK_FILE, BOARD_FILE, DEBUG_FILE, SWARM_FILE, LOGS_DIR, WORKTREES_DIR,
  BOARD_KINDS, TIERS, EFFORTS, normEffort,
  withLock, getLastLockWaitMs, readPlanRaw, readPlan, writePlanAtomic, updatePlan,
  appendBoard, readBoard, activeHolds, deleteGroupBoard,
  logDebug, readDebug, clearDebug, summarizeDebug,
  readSwarmState, writeSwarmState,
  normScopeItem, scopesOverlap, hasCycle,
};
