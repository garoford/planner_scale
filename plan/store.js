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
const SWARM_FILE = path.join(DATA_DIR, "swarm.json");
const LOGS_DIR = path.join(DATA_DIR, "logs");
const WORKTREES_DIR = path.join(DATA_DIR, ".worktrees");

const BOARD_KINDS = new Set(["info", "contract", "discovery", "hold", "unhold", "merge", "quota", "error"]);
const TIERS = ["alto", "medio", "bajo"];

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, Math.max(1, ms));

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Lock atómico con recuperación de locks viejos (si un proceso murió sin soltarlo).
function withLock(fn, { timeoutMs = 6000, staleMs = 30000 } = {}) {
  ensureDataDir();
  const deadline = Date.now() + timeoutMs;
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
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(LOCK_FILE, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error("No se pudo obtener el lock de plan/data/.lock (otro proceso bloqueado).");
      }
      sleepSync(20 + Math.floor(Math.random() * 25));
    }
  }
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
function appendBoard({ kind = "info", card = "", agent = "", runner = "", msg = "" }) {
  ensureDataDir();
  const k = BOARD_KINDS.has(kind) ? kind : "info";
  const entry = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    ts: new Date().toISOString(),
    kind: k,
    ...(card ? { card } : {}),
    ...(agent ? { agent } : {}),
    ...(runner ? { runner } : {}),
    msg: String(msg || "").trim(),
  };
  fs.appendFileSync(BOARD_FILE, JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

function readBoard({ limit = 80, card = "", kind = "" } = {}) {
  let raw = "";
  try { raw = fs.readFileSync(BOARD_FILE, "utf8"); } catch { return []; }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (card && e.card !== card) continue;
      if (kind && e.kind !== kind) continue;
      out.push(e);
    } catch {}
  }
  return limit > 0 ? out.slice(-limit) : out;
}

// Holds activos: un hold sigue activo hasta que llegue un unhold posterior para el mismo target ("*" o cardId).
function activeHolds(entries = null) {
  const list = entries || readBoard({ limit: 0 });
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
  DATA_DIR, PLAN_FILE, LOCK_FILE, BOARD_FILE, SWARM_FILE, LOGS_DIR, WORKTREES_DIR,
  BOARD_KINDS, TIERS,
  withLock, readPlanRaw, readPlan, writePlanAtomic, updatePlan,
  appendBoard, readBoard, activeHolds,
  readSwarmState, writeSwarmState,
  normScopeItem, scopesOverlap, hasCycle,
};
