#!/usr/bin/env node
// Escáner bruto de CLIs de agentes + clasificación por ranking (Artificial Analysis) + circuit breaker de cuotas.
// Sin dependencias: solo Node estándar.
//   node plan/runners.js scan [--quiet]       detecta CLIs instalados y sus modelos (sin clasificar)
//   node plan/runners.js rank                 clasifica y ordena tiers según artificialanalysis.ai/leaderboards/models
//   node plan/runners.js list [--raw]         muestra estado de tiers, ranking y cuotas (o modelos brutos)
//   node plan/runners.js tier <nivel> <spec…> clasifica specs (<cli>:<modelo>) en alto|medio|bajo
//   node plan/runners.js cooldown <spec> [min] [--motivo "…"]
//   node plan/runners.js ready <spec>
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { DATA_DIR, TIERS, EFFORTS, normEffort, logDebug } = require("./store");

const RUNNERS_FILE = process.env.PLANNER_RUNNERS || path.join(DATA_DIR, "runners.json");
const HOME = os.homedir();
const DEFAULT_MIN_QUOTA_PCT = 15;
const LEADERBOARD_URL = "https://artificialanalysis.ai/leaderboards/models";
const DEFAULT_ALTO_PCT = 80;
const DEFAULT_MEDIO_PCT = 50;
const EFFORT_TO_EN = { bajo: "low", medio: "medium", alto: "high", max: "max" };

function execAsync(bin, args, timeoutMs = 4500) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: process.env }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
        out: String(stdout || "") + "\n" + String(stderr || ""),
      });
    });
  });
}

function whichSync(bin) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const full = path.join(d, bin);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {}
  }
  return null;
}

const exists = (...parts) => {
  try { return fs.existsSync(path.join(...parts)); } catch { return false; }
};

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function firstLine(s) {
  return String(s || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
}

function uniq(arr) {
  return [...new Set(arr.filter(Boolean))];
}

/* ---------- Detectores brutos por CLI (sin inventar tiers) ---------- */

// Lista de modelos de Claude Code: la da él mismo al abrir una sesión (la misma del selector /model), sin
// llamar al modelo ni gastar cuota. Dice a qué versión apunta hoy cada alias (opus → Opus 5.6).
function askClaudeModels(bin = "claude", timeoutMs = 10000) {
  return new Promise((resolve) => {
    let child, buf = "", done = false;
    const finish = (list) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child?.kill(); } catch {}
      resolve(Array.isArray(list) ? list : []);
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      child = require("child_process").spawn(bin, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--no-session-persistence", "--strict-mcp-config", "--settings", '{"disableAllHooks":true}'], { stdio: ["pipe", "pipe", "ignore"], env: process.env });
    } catch { return finish(); }
    child.on("error", () => finish());
    child.on("close", () => finish());
    child.stdin.on("error", () => {});
    child.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
        let j;
        try { j = JSON.parse(buf.slice(0, i)); } catch { continue; }
        if (j.type === "control_response") return finish(j.response?.response?.models);
      }
    });
    child.stdin.write(JSON.stringify({ type: "control_request", request_id: "modelos", request: { subtype: "initialize" } }) + "\n");
  });
}

// Alias (siguen a la versión más nueva) y, de cada familia, también la versión anterior con su nombre completo.
const CLAUDE_ALIASES = ["opus", "sonnet", "haiku"];
const CLAUDE_VERSIONS = 2;
function pickClaudeModels(list, preferred = "") {
  const models = [], meta = {}, perFamily = new Map(), seen = new Set();
  for (const x of list || []) {
    const value = String(x?.value || "").trim();
    const id = String(x?.resolvedModel || value).replace(/\[.*\]$/, "");
    const fam = id.match(/^claude-([a-z]+)-\d/)?.[1];
    if (!value || value === "default" || !fam || seen.has(id)) continue;
    const n = perFamily.get(fam) || 0;
    if (n >= CLAUDE_VERSIONS) continue;
    perFamily.set(fam, n + 1);
    seen.add(id);
    models.push(value);
    meta[value] = { label: String(x.displayName || id), id };
  }
  const listed = models.length > 0;
  // Los alias valen siempre para --model, aunque esta vez no se sepa su versión.
  for (const a of CLAUDE_ALIASES) if (!models.includes(a)) models.push(a);
  // El modelo por defecto del usuario va primero; si es el nombre completo de un alias, basta el alias.
  const pref = models.find((m) => m === preferred || meta[m]?.id === preferred) || preferred;
  return { models: uniq([pref, ...models]), meta, listed };
}

async function claudeModels(bin = "claude") {
  const cfg = readJsonSafe(path.join(HOME, ".claude", "settings.json"));
  return pickClaudeModels(await askClaudeModels(bin), typeof cfg?.model === "string" ? cfg.model.trim() : "");
}

// Nombre con versión de un modelo cuyo identificador no la dice (claude:opus → «Opus 5.6»); vacío si no hace falta.
function versionLabel(d, spec) {
  const { cli, model } = parseSpec(spec);
  const m = (d.clis || []).find((c) => c.id === cli)?.modelMeta?.[model];
  return m?.id && m.id !== model ? m.label : "";
}

async function probeClaude() {
  const binPath = whichSync("claude");
  if (!binPath) return null;
  const [ver, found] = await Promise.all([execAsync("claude", ["--version"], 3000), claudeModels()]);
  const auth = Boolean(
    process.env.ANTHROPIC_API_KEY ||
    exists(HOME, ".claude", ".credentials.json") ||
    exists(HOME, ".claude.json") ||
    exists(HOME, ".claude", "settings.json")
  );
  return {
    id: "claude",
    name: "Claude Code",
    bin: "claude",
    path: binPath,
    version: firstLine(ver.out),
    auth,
    models: found.models,
    ...(found.listed ? { modelMeta: found.meta } : {}),
    modelSource: found.listed ? "cli" : "aliases",
  };
}

async function probeGemini() {
  const binPath = whichSync("gemini");
  if (!binPath) return null;
  const ver = await execAsync("gemini", ["--version"], 3000);
  const auth = Boolean(
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    exists(HOME, ".gemini", "oauth_creds.json") ||
    exists(HOME, ".gemini", "settings.json")
  );
  const models = [];
  const cfg = readJsonSafe(path.join(HOME, ".gemini", "settings.json"));
  const cfgModel = cfg && (typeof cfg.model === "string" ? cfg.model : cfg.model?.name || cfg.selectedModel);
  if (cfgModel && typeof cfgModel === "string") models.push(cfgModel.trim());
  const list = await execAsync("gemini", ["--list-models"], 3000);
  if (list.ok) {
    for (const line of list.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^[-*]?\s*([a-z0-9][a-z0-9._:/-]{2,})/i);
      if (m && !/^available|^models|^usage/i.test(m[1])) models.push(m[1]);
    }
  }
  if (!models.length) models.push("default");
  return {
    id: "gemini",
    name: "Gemini CLI",
    bin: "gemini",
    path: binPath,
    version: firstLine(ver.out),
    auth,
    models: uniq(models),
    modelSource: list.ok ? "cli" : "config",
  };
}

async function probeCodex() {
  const binPath = whichSync("codex");
  if (!binPath) return null;
  const ver = await execAsync("codex", ["--version"], 3000);
  const auth = Boolean(
    process.env.OPENAI_API_KEY ||
    exists(HOME, ".codex", "auth.json") ||
    exists(HOME, ".codex", "config.toml")
  );
  const models = [];
  try {
    const toml = fs.readFileSync(path.join(HOME, ".codex", "config.toml"), "utf8");
    const m = toml.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    if (m) models.push(m[1].trim());
  } catch {}
  const cache = readJsonSafe(path.join(HOME, ".codex", "models_cache.json"));
  if (cache && Array.isArray(cache.models)) {
    for (const item of cache.models) {
      const slug = typeof item === "string" ? item : item?.slug || item?.id;
      if (slug) models.push(slug);
    }
  }
  if (!models.length) models.push("default");
  return {
    id: "codex",
    name: "Codex CLI",
    bin: "codex",
    path: binPath,
    version: firstLine(ver.out),
    auth,
    models: uniq(models),
    modelSource: models.length > 1 ? "cache" : "config",
  };
}

async function probeOpencode() {
  const binPath = whichSync("opencode");
  if (!binPath) return null;
  const [ver, list] = await Promise.all([
    execAsync("opencode", ["--version"], 3000),
    execAsync("opencode", ["models"], 4500),
  ]);
  const auth = Boolean(
    exists(HOME, ".local", "share", "opencode", "auth.json") ||
    exists(HOME, ".config", "opencode", "opencode.json") ||
    process.env.OPENAI_API_KEY ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.OPENROUTER_API_KEY
  );
  const models = [];
  if (list.ok) {
    for (const raw of list.stdout.split(/\r?\n/)) {
      const l = raw.trim();
      if (!l || /\s/.test(l) || /^available|^models|^provider/i.test(l)) continue;
      models.push(l);
    }
  }
  if (!models.length) models.push("default");
  return {
    id: "opencode",
    name: "OpenCode",
    bin: "opencode",
    path: binPath,
    version: firstLine(ver.out),
    auth,
    models: uniq(models),
    modelSource: list.ok ? "cli" : "fallback",
  };
}

// Grok Build suele instalarse como binario `agent` (y/o alias `grok`).
// Comprobamos `--version` / `--help` para verificar que realmente es Grok Build y no otro `agent`.
async function probeGrokBuild() {
  let chosen = null;
  let versionLine = "";
  for (const bin of ["agent", "grok"]) {
    const binPath = whichSync(bin);
    if (!binPath) continue;
    const ver = await execAsync(bin, ["--version"], 3000);
    let combined = ver.out;
    if (!/\bgrok\b|grok build/i.test(combined)) {
      const help = await execAsync(bin, ["--help"], 3000);
      combined += "\n" + help.out;
    }
    if (/\bgrok\b|grok build/i.test(combined)) {
      chosen = { bin, path: binPath };
      versionLine = firstLine(ver.out) || "grok";
      break;
    }
  }
  if (!chosen) return null;
  // `models` consulta al servidor: con la máquina cargada puede tardar o fallar, así que reintenta una vez.
  const listModels = async () => {
    let r = await execAsync(chosen.bin, ["models"], 20000);
    if (!r.ok || !/^\s*[-*]\s+\S/m.test(r.stdout)) r = await execAsync(chosen.bin, ["models"], 20000);
    return r;
  };
  const [list, usage] = await Promise.all([
    listModels(),
    execAsync(chosen.bin, ["usage", "--json"], 10000),
  ]);
  const out = list.out;
  const loggedIn = /logged in/i.test(out);
  const auth = Boolean(loggedIn || process.env.XAI_API_KEY || exists(HOME, ".grok", "agent_id"));
  const models = [];
  let defaultModel = "";
  for (const raw of out.split(/\r?\n/)) {
    const dm = raw.match(/^\s*Default model:\s*(\S+)/i);
    if (dm) { defaultModel = dm[1].trim(); continue; }
    const m = raw.match(/^\s*[-*]\s+([a-z0-9][a-z0-9._:/-]*)/i);
    if (m && m[1] !== "default") models.push(m[1].trim());
  }
  if (defaultModel) models.unshift(defaultModel);
  const listed = models.length > 0;
  if (!models.length) models.push("default");
  const quota = parseGrokUsage(usage.stdout);
  return {
    id: "grok",
    name: "Grok Build",
    bin: chosen.bin,
    path: chosen.path,
    version: versionLine,
    auth,
    ...(defaultModel ? { defaultModel } : {}),
    ...(quota.length ? { quota } : {}),
    models: uniq(models),
    modelSource: listed ? "cli" : "fallback",
  };
}

const GROK_NATIVE_GROUP = "Modelos Grok";
const GROK_OTHER_GROUP = "Modelos de terceros";
const isGrokNative = (model) => /^grok(-|$)/i.test(String(model || ""));

function parseGrokUsage(stdout) {
  try {
    const j = JSON.parse(String(stdout || "").trim());
    if (!j || typeof j.usedPercent !== "number") return [];
    const remainingPct = Math.max(0, Math.round((100 - j.usedPercent) * 10) / 10);
    const payg = j.payAsYouGo?.mode === "enabled";
    // El porcentaje del CLI es solo de los modelos propios de Grok; los de terceros tienen su propio
    // límite mensual, que el CLI no expone (se aprende del error de límite, ver learnQuotaExhausted).
    return [{
      group: GROK_NATIVE_GROUP,
      window: j.period === "monthly" ? "mensual" : j.period || "mensual",
      remainingPct,
      usedPct: Math.round(j.usedPercent * 10) / 10,
      resetAt: j.resetsAt || "",
      payAsYouGo: payg,
    }];
  } catch {
    return [];
  }
}

function parseAgyUsage(out) {
  const quota = [];
  for (const raw of stripAnsi(out).split(/\r?\n/)) {
    // La fecha de reinicio falta cuando la ventana está entera («… Limit Remaining 100%»).
    const m = raw.trim().match(/^(.+?)\s+(Weekly|Five Hour)\s+Limit Remaining\s+(\d+)%\s*(\S*)$/i);
    if (m) {
      quota.push({
        group: m[1].trim(),
        window: m[2].toLowerCase() === "weekly" ? "semanal" : "5h",
        remainingPct: parseInt(m[3], 10),
        resetAt: m[4].trim(),
      });
    }
  }
  return quota;
}

function stripAnsi(s) {
  return String(s || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r[^\n]*\r/g, "\n");
}

async function probeAgy() {
  const binPath = whichSync("agy");
  if (!binPath) return null;
  const [ver, list, usage] = await Promise.all([
    execAsync("agy", ["--version"], 3000),
    execAsync("agy", ["models"], 8000),
    execAsync("agy", ["usage"], 10000),
  ]);
  const models = [];
  const meta = {};
  if (list.ok) {
    for (const raw of stripAnsi(list.stdout).split(/\r?\n/)) {
      const m = raw.trim().match(/^([a-z0-9][a-z0-9._:/-]+)\t+(.+)$/i);
      if (m) {
        models.push(m[1].trim());
        meta[m[1].trim()] = { label: m[2].trim() };
      }
    }
  }
  const quota = usage.ok ? parseAgyUsage(usage.out) : [];
  const auth = Boolean(models.length || quota.length || exists(HOME, ".gemini", "antigravity-cli"));
  if (!models.length) models.push("default");
  return {
    id: "agy",
    name: "Antigravity CLI",
    bin: "agy",
    path: binPath,
    version: firstLine(ver.out),
    auth,
    models: uniq(models),
    ...(Object.keys(meta).length ? { modelMeta: meta } : {}),
    ...(quota.length ? { quota } : {}),
    modelSource: Object.keys(meta).length ? "cli" : "fallback",
  };
}

/* ---------- Persistencia de runners.json ---------- */

function emptyTiers() {
  return { alto: [], medio: [], bajo: [] };
}

function cleanTiersObj(obj) {
  const out = emptyTiers();
  for (const t of TIERS) {
    out[t] = Array.isArray(obj?.[t]) ? obj[t].filter((spec) => parseSpec(spec).cli !== "pi") : [];
  }
  return out;
}

function defaultData() {
  return {
    version: 1,
    scannedAt: null,
    quotaCheckedAt: null,
    rankedAt: null,
    rankingSource: "",
    rankingLeader: null,
    rankingCutoffs: null,
    minQuotaPct: DEFAULT_MIN_QUOTA_PCT,
    classified: false,
    clis: [],
    tiers: emptyTiers(),
    groupTiers: {},
    rankings: {},
    state: {},
  };
}

function readRunners() {
  try {
    const d = JSON.parse(fs.readFileSync(RUNNERS_FILE, "utf8"));
    // Descarta Pi de los inventarios guardados por versiones anteriores.
    d.clis = (d.clis || []).filter((c) => c.id !== "pi");
    d.tiers = cleanTiersObj(d.tiers);
    const gt = {};
    if (d.groupTiers && typeof d.groupTiers === "object") {
      for (const [gid, tobj] of Object.entries(d.groupTiers)) {
        if (gid && tobj && typeof tobj === "object") gt[gid] = cleanTiersObj(tobj);
      }
    }
    d.groupTiers = gt;
    d.rankings ||= {};
    for (const spec of Object.keys(d.rankings)) if (parseSpec(spec).cli === "pi") delete d.rankings[spec];
    d.state ||= {};
    for (const spec of Object.keys(d.state)) if (parseSpec(spec).cli === "pi") delete d.state[spec];
    if (typeof d.minQuotaPct !== "number") d.minQuotaPct = DEFAULT_MIN_QUOTA_PCT;
    d.classified = Boolean(TIERS.some((t) => d.tiers[t].length > 0));
    expireCooldowns(d);
    syncGrokOthers(d);
    const grok = d.clis.find((c) => c.id === "grok");
    if (grok) shareGrokOthers(d, grok);
    return d;
  } catch {
    return defaultData();
  }
}

function getTiersForGroup(d, hiveId = "") {
  const gid = String(hiveId || "").trim();
  if (gid && d.groupTiers && d.groupTiers[gid]) return d.groupTiers[gid];
  return d.tiers || emptyTiers();
}

function isClassifiedForGroup(d, hiveId = "") {
  const tiers = getTiersForGroup(d, hiveId);
  return Boolean(TIERS.some((t) => (tiers[t] || []).length > 0));
}

function initGroupTiers(hiveId) {
  const gid = String(hiveId || "").trim();
  if (!gid) return readRunners();
  const d = readRunners();
  d.groupTiers ||= {};
  if (!d.groupTiers[gid]) {
    d.groupTiers[gid] = cleanTiersObj(d.tiers);
    writeRunners(d);
  }
  return d;
}

function deleteGroupTiers(hiveId) {
  const gid = String(hiveId || "").trim();
  if (!gid) return;
  const d = readRunners();
  if (d.groupTiers && Object.hasOwn(d.groupTiers, gid)) {
    delete d.groupTiers[gid];
    writeRunners(d);
  }
}

function writeRunners(d) {
  fs.mkdirSync(path.dirname(RUNNERS_FILE), { recursive: true });
  d.classified = Boolean(TIERS.some((t) => (d.tiers[t] || []).length > 0));
  const tmp = `${RUNNERS_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n");
  fs.renameSync(tmp, RUNNERS_FILE);
  return d;
}

function expireCooldowns(d) {
  const now = Date.now();
  let changed = false;
  for (const [k, st] of Object.entries(d.state || {})) {
    if (st.status === "cooldown" && st.cooldownUntil && Date.parse(st.cooldownUntil) <= now) {
      st.status = "ready";
      st.cooldownUntil = null;
      st.reason = "";
      changed = true;
    }
  }
  return changed;
}

async function scan() {
  const prev = readRunners();
  const t0 = Date.now();
  const timed = async (name, fn) => {
    const s = Date.now();
    const res = await fn();
    if (res) {
      res.probeMs = Date.now() - s;
      logDebug({ src: "scan", op: `probe_${name}`, ok: true, ms: res.probeMs, meta: { models: res.models.length, auth: res.auth } });
    }
    return res;
  };
  const found = (await Promise.all([
    timed("claude", probeClaude),
    timed("gemini", probeGemini),
    timed("codex", probeCodex),
    timed("opencode", probeOpencode),
    timed("grok", probeGrokBuild),
    timed("agy", probeAgy),
  ])).filter(Boolean);

  // Si un CLI no entregó su lista esta vez (timeout, red, CLI ocupado), conserva la del barrido anterior
  // en vez de dejarlo solo con "default"; y conserva la última cuota conocida hasta que se vuelva a consultar.
  for (const c of found) {
    const old = (prev.clis || []).find((x) => x.id === c.id);
    if (!old) continue;
    const oldReal = (old.models || []).some((m) => m !== "default");
    // Claude sin lista devuelve solo sus alias: vale más la lista anterior, que sabe las versiones.
    const newReal = c.modelSource !== "aliases" || !old.modelMeta ? (c.models || []).some((m) => m !== "default") : false;
    if (!newReal && oldReal) {
      c.models = old.models;
      if (old.modelMeta && !c.modelMeta) c.modelMeta = old.modelMeta;
      if (old.defaultModel && !c.defaultModel) c.defaultModel = old.defaultModel;
      c.modelSource = "anterior";
      logDebug({ src: "scan", op: `probe_${c.id}`, ok: false, error: "sin lista de modelos; se conserva la anterior", meta: { models: c.models.length } });
    }
    if (!c.quota && old.quota) { c.quota = old.quota; if (old.quotaAt) c.quotaAt = old.quotaAt; }
    // Lo aprendido de un error de límite no lo trae ninguna consulta: hay que conservarlo.
    else if (c.quota) c.quota = [...c.quota, ...learnedWindows(old, c.quota)];
  }

  const next = {
    version: 1,
    scannedAt: new Date().toISOString(),
    quotaCheckedAt: new Date().toISOString(),
    rankedAt: prev.rankedAt || null,
    rankingSource: prev.rankingSource || "",
    rankingLeader: prev.rankingLeader || null,
    rankingCutoffs: prev.rankingCutoffs || null,
    minQuotaPct: prev.minQuotaPct ?? DEFAULT_MIN_QUOTA_PCT,
    scanMs: Date.now() - t0,
    classified: prev.classified,
    clis: found,
    tiers: prev.tiers,
    groupTiers: prev.groupTiers || {},
    rankings: prev.rankings || {},
    ...(prev.lastScores ? { lastScores: prev.lastScores } : {}),
    state: prev.state,
  };
  logDebug({ src: "scan", op: "scan_total", ok: true, ms: next.scanMs, meta: { clis: found.length, models: found.reduce((n, c) => n + c.models.length, 0) } });
  return writeRunners(next);
}

// Cuota en vivo de Codex: `codex app-server` responde account/rateLimits/read sin gastar tokens.
function probeCodexQuota(bin = "codex", timeoutMs = 12000) {
  return new Promise((resolve) => {
    let child;
    try { child = require("child_process").spawn(bin, ["app-server"], { stdio: ["pipe", "pipe", "ignore"], env: process.env }); }
    catch { return resolve({ ok: false, quota: [] }); }
    let buf = "";
    let done = false;
    const finish = (quota) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill("SIGTERM"); } catch {}
      resolve({ ok: quota.length > 0, quota });
    };
    const timer = setTimeout(() => finish([]), timeoutMs);
    child.on("error", () => finish([]));
    child.on("close", () => finish([]));
    child.stdout.on("data", (chunk) => {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n");
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read" }) + "\n");
        } else if (msg.id === 2) {
          finish(parseCodexRateLimits(msg.result));
        }
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "planner", version: "1" } } }) + "\n");
  });
}

function windowName(mins) {
  if (mins === 300) return "5h";
  if (mins === 10080) return "semanal";
  if (!mins) return "";
  return mins % 1440 === 0 ? `${mins / 1440}d` : mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
}

const epochIso = (sec) => (typeof sec === "number" && sec > 0 ? new Date(sec * 1000).toISOString() : "");

// Codex puede tener varios límites: el general («codex») y otros propios de un modelo
// (normalModelSlug). Cada uno es un grupo; el general cubre a los modelos sin límite propio.
function parseCodexRateLimits(result) {
  const main = result?.rateLimits;
  if (!main) return [];
  const byId = result.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === "object" ? result.rateLimitsByLimitId : {};
  const limits = Object.keys(byId).length ? Object.values(byId) : [main];
  const quota = [];
  for (const rl of limits) {
    const general = !rl.normalModelSlug;
    const group = general ? (rl.planType || main.planType ? `Plan ${rl.planType || main.planType}` : "Codex") : (rl.limitName || rl.normalModelSlug);
    for (const w of [rl.primary, rl.secondary]) {
      if (!w || typeof w.usedPercent !== "number") continue;
      quota.push({
        group,
        window: windowName(w.windowDurationMins),
        remainingPct: rl.rateLimitReachedType ? 0 : Math.max(0, Math.round((100 - w.usedPercent) * 10) / 10),
        usedPct: w.usedPercent,
        resetAt: epochIso(w.resetsAt),
        ...(general ? {} : { match: `^${escRe(rl.normalModelSlug)}` }),
      });
    }
  }
  return quota;
}

const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Claude Code solo informa la cuota dentro de una respuesta (evento rate_limit_event de stream-json).
// Se lee de la salida de cualquier llamada y, si no hay ninguna reciente, con una consulta mínima a haiku.
function parseClaudeRateLimit(text) {
  let info = null;
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.includes("rate_limit_event")) continue;
    try { const j = JSON.parse(line.trim()); if (j.type === "rate_limit_event" && j.rate_limit_info) info = j.rate_limit_info; } catch {}
  }
  if (!info) return [];
  const wins = info.unifiedWindows || {};
  const quota = [];
  for (const [key, w] of Object.entries(wins)) {
    if (!w || typeof w.utilization !== "number") continue;
    const used = Math.round(w.utilization * 1000) / 10;
    // «seven_day_opus»: límite semanal solo de Opus; se aplica a ese modelo, no a los demás.
    const only = key.match(/^(five_hour|seven_day)_([a-z]+)$/);
    const base = only ? only[1] : key;
    quota.push({
      group: only ? only[2][0].toUpperCase() + only[2].slice(1) : "Claude",
      window: base === "five_hour" ? "5h" : base === "seven_day" ? "semanal" : key.replace(/_/g, " "),
      remainingPct: w.status === "rejected" ? 0 : Math.max(0, Math.round((100 - used) * 10) / 10),
      usedPct: used,
      resetAt: epochIso(w.resetsAt),
      ...(only ? { match: only[2] } : {}),
    });
  }
  if (!quota.length && info.status) {
    quota.push({ group: "Claude", window: info.rateLimitType || "", remainingPct: info.status === "rejected" ? 0 : 100, resetAt: epochIso(info.resetsAt) });
  }
  return quota;
}

async function probeClaudeQuota(bin = "claude") {
  const res = await execAsync(bin, ["-p", "ok", "--model", "haiku", "--max-turns", "1", "--output-format", "stream-json", "--verbose", "--no-session-persistence"], 60000);
  const quota = parseClaudeRateLimit(res.stdout);
  return { ok: quota.length > 0, quota };
}

// Cada cuánto se vuelve a preguntar a cada CLI. Las consultas gratuitas van cada minuto;
// la de Claude gasta una llamada mínima, así que espera más (y se ahorra si un trabajador ya la trajo).
// La de grok es mensual y su consulta tarda (y a veces cuelga): cada 5 min basta.
// Si la consulta de un CLI falla seguido, la siguiente espera el doble cada vez (como mucho 10 min).
const QUOTA_MAX_AGE_MS = { claude: 5 * 60 * 1000, grok: 5 * 60 * 1000, default: 60 * 1000 };
const quotaBackoff = (c) => 2 ** Math.min(3, c.quotaFails || 0);

async function fetchCliQuota(c) {
  if (c.id === "agy") {
    const res = await execAsync(c.bin || "agy", ["usage"], 10000);
    return { ok: res.ok, quota: res.ok ? parseAgyUsage(res.out) : [] };
  }
  if (c.id === "grok") {
    const res = await execAsync(c.bin || "agent", ["usage", "--json"], 10000);
    return { ok: res.ok, quota: res.ok ? parseGrokUsage(res.stdout) : [] };
  }
  if (c.id === "codex") return probeCodexQuota(c.bin || "codex");
  if (c.id === "claude") return probeClaudeQuota(c.bin || "claude");
  return null;
}

// Ventanas aprendidas de un error de límite (el CLI no las informa) que siguen vigentes y que la
// consulta nueva no cubre.
function learnedWindows(c, fresh = []) {
  return (c.quota || []).filter((q) => q.learned && (!q.resetAt || Date.parse(q.resetAt) > Date.now()) &&
    !fresh.some((f) => f.group === q.group && f.window === q.window));
}

// La cuota es de la cuenta, no del proyecto: lo que un proyecto aprende de un error de límite (o de «Reactivar»)
// vale para todos los del mismo usuario. Se comparte en su HOME; si no se puede leer o escribir, cada proyecto
// sigue con lo suyo. Manda siempre lo más reciente. { grok: { out, resetAt, at } }
const SHARED_FILE = path.join(HOME, ".cache", "planner_scale", "cuotas.json");
function readShared() {
  const s = readJsonSafe(SHARED_FILE)?.grok;
  return s && s.at && !(s.out && !(Date.parse(s.resetAt) > Date.now())) ? s : null;
}
function writeShared(grok) {
  try {
    fs.mkdirSync(path.dirname(SHARED_FILE), { recursive: true });
    const tmp = `${SHARED_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ grok }) + "\n");
    fs.renameSync(tmp, SHARED_FILE);
  } catch {}
}
function shareGrokOthers(d, c) {
  const isWin = (q) => q.learned && q.group === GROK_OTHER_GROUP;
  const win = (c.quota || []).find((q) => isWin(q) && Date.parse(q.resetAt) > Date.now());
  const shared = readShared();
  if (win && (!shared || (win.at || "") > shared.at)) {
    win.at ||= new Date().toISOString();
    return writeShared({ out: true, resetAt: win.resetAt, at: win.at });
  }
  if (!shared || shared.at === win?.at) return;
  c.quota = (c.quota || []).filter((q) => !isWin(q));
  if (shared.out) {
    if ((c.models || []).some((m) => m !== "default" && !isGrokNative(m)))
      c.quota.push({ group: GROK_OTHER_GROUP, window: "mensual", remainingPct: 0, usedPct: 100, resetAt: shared.resetAt, learned: true, at: shared.at });
  } else if (win) {
    // Otro proyecto los reactivó después: aquí también vuelven.
    for (const [k, st] of Object.entries(d.state || {})) {
      const p = parseSpec(k);
      if (p.cli === "grok" && !isGrokNative(p.model) && st.status === "cooldown" && st.reason === "quota") { st.status = "ready"; st.cooldownUntil = null; st.reason = ""; }
    }
  }
}

// Los modelos de terceros de grok comparten un solo límite mensual: si uno está sin cuota, lo están todos.
// Se comprueba en cada lectura, por si el dato del grupo se perdió y solo quedó la pausa de un modelo.
function syncGrokOthers(d) {
  const c = (d.clis || []).find((x) => x.id === "grok");
  if (!c) return;
  const paused = Object.entries(d.state || {}).filter(([k, st]) => {
    const p = parseSpec(k);
    return p.cli === "grok" && p.model !== "default" && !isGrokNative(p.model) && st.status === "cooldown" && st.reason === "quota" && Date.parse(st.cooldownUntil) > Date.now();
  }).map(([, st]) => st);
  if (!paused.length) return;
  const live = (q) => q.learned && q.group === GROK_OTHER_GROUP && (!q.resetAt || Date.parse(q.resetAt) > Date.now());
  let win = (c.quota || []).find(live);
  if (!win) {
    const until = paused.map((st) => st.cooldownUntil).sort().at(-1);
    // El error solo da el día; la hora exacta del reinicio es la del ciclo mensual, si es ese mismo.
    const monthly = (c.quota || []).find((q) => q.group === GROK_NATIVE_GROUP)?.resetAt || "";
    const same = monthly && Date.parse(monthly) > Date.now() && Math.abs(Date.parse(monthly) - Date.parse(until)) < 36 * 3600 * 1000;
    win = { group: GROK_OTHER_GROUP, window: "mensual", remainingPct: 0, usedPct: 100, resetAt: same ? monthly : until, learned: true };
    c.quota = [...(c.quota || []).filter((q) => !(q.learned && q.group === GROK_OTHER_GROUP)), win];
  }
  // Vuelven todos a la vez: ninguno se queda en pausa después del reinicio.
  if (win.resetAt) for (const st of paused) if (Date.parse(st.cooldownUntil) > Date.parse(win.resetAt)) st.cooldownUntil = win.resetAt;
}

// Un modelo dio error de límite: si el CLI agrupa la cuota (grok: propios / terceros), marca agotado
// todo su grupo hasta el reinicio, para no probar sus modelos uno por uno.
function learnQuotaExhausted(d, spec, output, untilIso) {
  const { cli, model } = parseSpec(spec);
  if (cli !== "grok") return false;
  const c = (d.clis || []).find((x) => x.id === cli);
  if (!c) return false;
  const group = isGrokNative(model) ? GROK_NATIVE_GROUP : GROK_OTHER_GROUP;
  const monthly = (c.quota || []).find((q) => q.group === GROK_NATIVE_GROUP)?.resetAt || "";
  // El ciclo es el mismo para los dos grupos: si se conoce la hora exacta del reinicio, manda esa.
  const resetAt = monthly && (!untilIso || Math.abs(Date.parse(monthly) - Date.parse(untilIso)) < 36 * 3600 * 1000) ? monthly : untilIso || monthly || new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  c.quota = (c.quota || []).filter((q) => !(q.group === group && q.learned));
  if (group === GROK_NATIVE_GROUP) {
    for (const q of c.quota) if (q.group === group) q.remainingPct = 0;
    if (c.quota.some((q) => q.group === group)) return true;
  }
  c.quota.push({ group, window: "mensual", remainingPct: 0, usedPct: 100, resetAt, learned: true, at: new Date().toISOString() });
  if (group === GROK_OTHER_GROUP) shareGrokOthers(d, c);
  return true;
}

// Guarda la cuota de un CLI sobre el runners.json más reciente (no pisa cooldowns escritos entretanto).
function storeCliQuota(cliId, quota) {
  if (!Array.isArray(quota) || !quota.length) return null;
  const d = readRunners();
  const c = d.clis.find((x) => x.id === cliId);
  if (!c) return null;
  c.quota = quota;
  c.quotaAt = new Date().toISOString();
  return writeRunners(d);
}

// Lee la cuota que un CLI dejó en su propia salida (hoy: Claude con stream-json).
function ingestQuotaFromOutput(cliId, text) {
  if (cliId !== "claude") return null;
  const q = parseClaudeRateLimit(text);
  return q.length ? storeCliQuota(cliId, q) : null;
}

// Consulta cuotas/usage de los CLIs instalados. Cada CLI tiene su propia antigüedad máxima,
// así que llamarla a menudo solo pregunta a los que tienen el dato viejo.
async function refreshQuotas({ force = false, maxAgeMs = null, only = null } = {}) {
  const d = readRunners();
  if (!d.clis.length) return d;
  const t0 = Date.now();
  const due = d.clis.filter((c) => {
    if (c.auth === false) return false;
    if (force) return true;
    if (only) return only(c);
    const base = maxAgeMs ?? QUOTA_MAX_AGE_MS[c.id] ?? QUOTA_MAX_AGE_MS.default;
    const age = Math.min(base * quotaBackoff(c), Math.max(base, 10 * 60 * 1000));
    return !c.quotaAt || Date.now() - Date.parse(c.quotaAt) >= age;
  });
  const results = await Promise.all(due.map(async (c) => {
    const s = Date.now();
    // De paso, la lista de modelos de Claude: el CLI se actualiza solo y sus alias cambian de versión.
    const [r, cm] = await Promise.all([
      fetchCliQuota(c).catch(() => ({ ok: false, quota: [] })),
      c.id === "claude" ? claudeModels(c.bin || "claude").catch(() => null) : null,
    ]);
    if (r && cm?.listed) r.claude = cm;
    if (r) logDebug({ src: "quota", op: `check_${c.id}`, ok: r.ok, ms: Date.now() - s, meta: { windows: r.quota.length } });
    return [c.id, r];
  }));
  // Relee antes de escribir: mientras esperábamos, otro proceso pudo marcar cooldowns.
  const fresh = readRunners();
  const now = new Date().toISOString();
  for (const [id, r] of results) {
    const c = fresh.clis.find((x) => x.id === id);
    if (!c || !r) continue;
    if (r.claude) { c.models = r.claude.models; c.modelMeta = r.claude.meta; c.modelSource = "cli"; }
    if (r.quota.length) c.quota = [...r.quota, ...learnedWindows(c, r.quota)];
    if (r.ok) delete c.quotaFails; else c.quotaFails = (c.quotaFails || 0) + 1;
    c.quotaAt = now;
  }
  fresh.quotaCheckedAt = now;
  logDebug({ src: "quota", op: "check_total", ok: true, ms: Date.now() - t0, meta: { clis: due.map((c) => c.id) } });
  return writeRunners(fresh);
}

// Grupos de cuota: cada CLI separa sus modelos propios de los de terceros, y algunos tienen
// límites de un solo modelo. Esta es la única regla de qué ventana vale para qué modelo.
//   grok:   «Modelos Grok» (propios) y «Modelos de terceros», los dos mensuales.
//   agy:    «Gemini Models» (propios) y «Claude and GPT models» (terceros), 5h + semanal.
//   codex:  el plan (todos) y límites de un modelo (match); claude: igual (p. ej. Opus semanal).
function quotaGroupOf(cli, model, groupName) {
  if (cli === "grok") return isGrokNative(model) ? GROK_NATIVE_GROUP : GROK_OTHER_GROUP;
  if (cli === "agy") {
    const isGem = /gemini/i.test(model);
    return isGem ? /gemini/i.test(groupName) : !/gemini/i.test(groupName);
  }
  return null;
}

function quotaApplies(cli, model, q) {
  if (q.match) { try { return new RegExp(q.match, "i").test(String(model || "")); } catch { return false; } }
  const g = quotaGroupOf(cli, model, q.group);
  if (typeof g === "string") return q.group === g;
  if (typeof g === "boolean") return g;
  return true;
}

// Propios o terceros, para mostrarlo: el CLI es del mismo proveedor que el modelo.
function quotaScope(cli, group) {
  if (cli === "grok") return group === GROK_NATIVE_GROUP ? "propios" : "terceros";
  if (cli === "agy") return /gemini/i.test(group) ? "propios" : "terceros";
  return "propios";
}

const QUOTA_LABEL = { [GROK_NATIVE_GROUP]: "Grok", [GROK_OTHER_GROUP]: "Terceros", "Gemini Models": "Gemini", "Claude and GPT models": "Claude y GPT" };

// Resumen por CLI para la página: grupos con sus ventanas y cuántos modelos cubre cada uno.
// Los grupos que el CLI no informa (terceros de grok) salen igual, sin ventanas, para que se vea.
function quotaSummary(d) {
  return (d.clis || []).filter((c) => c.auth !== false).map((c) => {
    const groups = new Map();
    const add = (name) => {
      if (!groups.has(name)) groups.set(name, { group: name, label: QUOTA_LABEL[name] || name, scope: quotaScope(c.id, name), windows: [], models: 0, members: [] });
      return groups.get(name);
    };
    if (c.id === "grok") { add(GROK_NATIVE_GROUP); if ((c.models || []).some((m) => !isGrokNative(m) && m !== "default")) add(GROK_OTHER_GROUP); }
    for (const q of c.quota || []) {
      if (q.learned && q.resetAt && Date.parse(q.resetAt) <= Date.now()) continue;
      add(q.group).windows.push({ window: q.window, remainingPct: q.remainingPct, resetAt: q.resetAt || "", ...(q.learned ? { learned: true } : {}), ...(q.payAsYouGo ? { payAsYouGo: true } : {}) });
    }
    for (const m of c.models || []) {
      for (const g of groups.values()) if (quotaApplies(c.id, m, { group: g.group, match: (c.quota || []).find((q) => q.group === g.group)?.match })) { g.models++; g.members.push(m); }
    }
    return { cli: c.id, name: c.name, quotaAt: c.quotaAt || "", groups: [...groups.values()] };
  });
}

// Calcula la cuota restante aplicable a un spec concreto (<cli>:<modelo>).
function quotaForSpec(d, spec) {
  const { cli, model } = parseSpec(spec);
  const c = (d.clis || []).find((x) => x.id === cli);
  if (!c || !Array.isArray(c.quota) || !c.quota.length) return null;
  const relevant = c.quota.filter((q) => quotaApplies(cli, model, q) && !(q.learned && q.resetAt && Date.parse(q.resetAt) <= Date.now()));
  if (!relevant.length) return null;
  // Si el plan tiene pay-as-you-go habilitado, no bloquea por cuota mensual
  const blocking = relevant.filter((q) => !q.payAsYouGo && typeof q.remainingPct === "number");
  if (!blocking.length) return { remainingPct: 100, payAsYouGo: true, windows: relevant };
  const min = blocking.reduce((a, b) => (b.remainingPct < a.remainingPct ? b : a));
  return { remainingPct: min.remainingPct, window: min.window, group: min.group, resetAt: min.resetAt || "", ...(min.learned ? { learned: true } : {}), windows: relevant };
}

// Informe de cobertura: qué CLIs autenticados y cuántos modelos faltan por clasificar.
function unclassifiedReport(d, { hiveId = "" } = {}) {
  const tiers = getTiersForGroup(d, hiveId);
  const assigned = new Set(TIERS.flatMap((t) => tiers[t] || []).map((s) => parseSpec(s).spec));
  const missingClis = [];
  const missingModels = [];
  for (const c of d.clis || []) {
    if (c.auth === false) continue;
    let cliCount = 0;
    for (const m of c.models || []) {
      const spec = `${c.id}:${m}`;
      if (assigned.has(spec) || assigned.has(`${c.id}:${baseModel(c.id, m)}`)) cliCount++;
      else missingModels.push(spec);
    }
    if (cliCount === 0 && (c.models || []).length > 0) missingClis.push(c.id);
  }
  return { assignedCount: assigned.size, missingClis, missingModelsCount: missingModels.length, missingModels };
}

/* ---------- Ranking externo (Artificial Analysis Intelligence Index) ---------- */

function isNativeCliForModel(cliId, model) {
  const clean = String(model || "").replace(/^[^/]+\//, "").trim();
  switch (cliId) {
    case "claude": return /^(claude|opus|sonnet|haiku|fable)\b/i.test(clean);
    case "codex": return /^(gpt|o[1-9]|codex)\b/i.test(clean);
    case "gemini":
    case "agy": return /^(gemini|gemma)\b/i.test(clean);
    case "grok": return /^grok\b/i.test(clean);
    default: return false;
  }
}

function extractInitialModels(html) {
  const chunks = [];
  const re = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g;
  let m;
  while ((m = re.exec(html))) {
    try { chunks.push(JSON.parse('"' + m[1] + '"')); } catch {}
  }
  const full = chunks.join("");
  const marker = '"initialModels":[';
  const idx = full.indexOf(marker);
  if (idx < 0) throw new Error("No se encontró la tabla de modelos en artificialanalysis.ai.");
  const start = idx + '"initialModels":'.length;
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let i = start; i < full.length; i++) {
    const ch = full[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
    }
  }
  if (end < 0) throw new Error("Datos de ranking incompletos en artificialanalysis.ai.");
  const all = JSON.parse(full.slice(start, end));
  const ranked = all.filter((x) => typeof x?.intelligenceIndex === "number" && Number.isFinite(x.intelligenceIndex) && x.release?.slug);
  if (!ranked.length) throw new Error("El leaderboard no contiene puntajes de Intelligence Index.");
  ranked.sort((a, b) => b.intelligenceIndex - a.intelligenceIndex);
  return { models: ranked, leader: ranked[0] };
}

async function fetchLeaderboard({ timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(LEADERBOARD_URL, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "planner_scale/1.0",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) throw new Error(`artificialanalysis.ai respondió HTTP ${res.status}`);
    const html = await res.text();
    return extractInitialModels(html);
  } catch (err) {
    if (err?.name === "AbortError") throw new Error("Tiempo agotado al consultar artificialanalysis.ai.");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function buildSlugIndex(models) {
  const bySlug = new Map();
  for (const x of models) {
    const slug = String(x.release.slug).toLowerCase();
    if (!bySlug.has(slug)) bySlug.set(slug, []);
    bySlug.get(slug).push({
      slug,
      name: x.name || x.release.name || slug,
      suffix: String(x.suffix || ""),
      score: x.intelligenceIndex,
    });
  }
  for (const list of bySlug.values()) list.sort((a, b) => b.score - a.score);
  return bySlug;
}

function candidateSlugs(baseModel) {
  const clean = String(baseModel || "").replace(/^[^/]+\//, "").trim().toLowerCase();
  const toSlug = (s) => s.replace(/[._\s]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  const raw = toSlug(clean);
  if (!raw) return [];
  const expand = (s) => {
    const out = [s];
    const pForm = s.replace(/(\d)p(\d)/g, "$1-$2");
    if (pForm !== s) out.push(pForm);
    const vForm = s.replace(/\bv(\d)(\d)(?!\d)/g, "v$1-$2");
    if (vForm !== s) out.push(vForm);
    return out;
  };
  const baseForms = [raw];
  const stripped = raw.replace(/-(?:20\d{6}|\d{4}|preview|latest)$/g, "");
  if (stripped && stripped !== raw) baseForms.push(stripped);
  const noOneZero = stripped.replace(/-1-0$/, "");
  if (noOneZero && noOneZero !== stripped) baseForms.push(noOneZero);
  return uniq(baseForms.flatMap(expand));
}

function pickVariantForEffort(variants, effort) {
  if (!variants || !variants.length) return null;
  if (!effort) return variants[0]; // sin sufijo de esfuerzo: toma la capacidad máxima del modelo
  const tokenOf = (v) => v.suffix.toLowerCase().split(/[,\s(]/)[0];
  const exact = variants.find((v) => tokenOf(v) === effort);
  if (exact) return exact;
  const fallbacks = {
    max: ["xhigh", "high"],
    xhigh: ["max", "high"],
    high: ["xhigh", "medium"],
    medium: ["high", "low"],
    low: ["non-reasoning", "medium"],
  };
  for (const fb of fallbacks[effort] || []) {
    const hit = variants.find((v) => tokenOf(v) === fb);
    if (hit) return hit;
  }
  return null;
}

// El ranking retira las versiones anteriores al salir una nueva, pero algunos CLIs aún las ofrecen (o las
// ofrecen como única opción). Para no perderlas, se guarda el último puntaje conocido de los modelos instalados.
function addLastScores(d, bySlug) {
  const last = d.lastScores ||= {};
  for (const r of Object.values(d.rankings || {})) {
    if (!r?.slug || typeof r.score !== "number") continue;
    const suffix = String(r.matched || "").match(/\(([^()]*)\)\s*$/)?.[1] || "";
    const list = last[r.slug] ||= [];
    if (!list.some((v) => v.suffix === suffix)) list.push({ slug: r.slug, name: r.matched, suffix, score: r.score });
  }
  for (const [slug, list] of Object.entries(last)) {
    if (!bySlug.has(slug)) bySlug.set(slug, list.map((v) => ({ ...v, old: true })).sort((a, b) => b.score - a.score));
  }
}
function keepLastScores(d, bySlug) {
  const used = new Set(Object.values(d.rankings).map((r) => r.slug));
  d.lastScores = Object.fromEntries([...used].map((slug) => [slug, (bySlug.get(slug) || []).map(({ old, ...v }) => v)]));
}

function matchModelToLeaderboard(cliId, model, bySlug) {
  const clean = String(model || "").replace(/^[^/]+\//, "").trim();
  if (!clean || clean === "default") return null;

  const effMatch = clean.match(/-(max|xhigh|high|medium|low)$/i);
  const effort = effMatch ? effMatch[1].toLowerCase() : "";
  const base = effort ? clean.slice(0, -effMatch[0].length) : clean;

  // Alias de Claude Code sin versión conocida → la versión líder de esa familia en el ranking
  if (cliId === "claude" && /^(opus|sonnet|haiku)$/i.test(base)) {
    const prefix = `claude-${base.toLowerCase()}-`;
    let bestVariants = null;
    let bestTop = -1;
    for (const [slug, variants] of bySlug.entries()) {
      if (slug.startsWith(prefix) && !variants[0].old && variants[0].score > bestTop) {
        bestTop = variants[0].score;
        bestVariants = variants;
      }
    }
    const hit = pickVariantForEffort(bestVariants, effort);
    if (!hit) return null;
    return {
      score: Math.round(hit.score * 10) / 10,
      rawScore: hit.score,
      matched: hit.name,
      slug: hit.slug,
      native: true,
    };
  }

  for (const slug of candidateSlugs(base)) {
    const variants = bySlug.get(slug);
    if (!variants) continue;
    const hit = pickVariantForEffort(variants, effort);
    if (!hit) continue;
    return {
      score: Math.round(hit.score * 10) / 10,
      rawScore: hit.score,
      matched: hit.name,
      slug: hit.slug,
      native: isNativeCliForModel(cliId, clean),
      ...(hit.old ? { old: true } : {}),
    };
  }
  return null;
}

// Cortes naturales 1D exactos (Fisher-Jenks): parte los puntajes en k grupos con la menor dispersión
// interna. Devuelve los grupos de mayor a menor.
function naturalBreaks(values, k) {
  const v = [...values].sort((a, b) => b - a), n = v.length;
  k = Math.max(1, Math.min(k, n));
  const pre = [0], pre2 = [0];
  for (const x of v) { pre.push(pre[pre.length - 1] + x); pre2.push(pre2[pre2.length - 1] + x * x); }
  const cost = (i, j) => { const m = j - i + 1, s1 = pre[j + 1] - pre[i]; return pre2[j + 1] - pre2[i] - (s1 * s1) / m; };
  const dp = Array.from({ length: k + 1 }, () => Array(n).fill(Infinity));
  const cut = Array.from({ length: k + 1 }, () => Array(n).fill(0));
  for (let j = 0; j < n; j++) dp[1][j] = cost(0, j);
  for (let g = 2; g <= k; g++) for (let j = g - 1; j < n; j++) for (let i = g - 1; i <= j; i++) {
    const c = dp[g - 1][i - 1] + cost(i, j);
    if (c < dp[g][j]) { dp[g][j] = c; cut[g][j] = i; }
  }
  const groups = [];
  let j = n - 1;
  for (let g = k; g >= 1; g--) { const i = g === 1 ? 0 : cut[g][j]; groups.unshift(v.slice(i, j + 1)); j = i - 1; }
  return groups;
}

// Niveles por los huecos reales entre puntajes del pool disponible, sin porcentajes fijos: se buscan
// los cortes naturales (empezando en 3 grupos y añadiendo hasta que expliquen el 90% de la varianza);
// el grupo de arriba es «alto», el de abajo «bajo» y los intermedios, «medio». Un mismo modelo por
// varios CLIs cuenta una sola vez.
function naturalCutoffs(scores) {
  const v = [...new Set(scores)];
  if (!v.length) return { altoMin: Infinity, medioMin: Infinity, groups: 0 };
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const total = v.reduce((a, b) => a + (b - mean) ** 2, 0);
  const fit = (g) => total ? 1 - g.reduce((s, x) => { const m = x.reduce((a, b) => a + b, 0) / x.length; return s + x.reduce((a, b) => a + (b - m) ** 2, 0); }, 0) / total : 1;
  let k = Math.min(3, v.length), groups = naturalBreaks(v, k);
  while (k < Math.min(6, v.length) && fit(groups) < 0.9) groups = naturalBreaks(v, ++k);
  const low = (g) => Math.min(...g);
  const altoMin = low(groups[0]);
  const medioMin = groups.length >= 3 ? low(groups[groups.length - 2]) : groups.length === 2 ? low(groups[1]) : altoMin;
  return { altoMin, medioMin, groups: groups.length };
}

async function rankFromLeaderboard({ altoPct = null, medioPct = null, timeoutMs = 15000, hiveId = "" } = {}) {
  const t0 = Date.now();
  const gid = String(hiveId || "").trim();
  let d = readRunners();
  if (!d.scannedAt || !d.clis.length) d = await scan();

  const { models, leader } = await fetchLeaderboard({ timeoutMs });
  const bySlug = buildSlugIndex(models);
  addLastScores(d, bySlug);
  const leaderScore = leader.intelligenceIndex;
  // Porcentajes del líder solo si se piden; si no, cortes naturales del pool (se calculan al final).
  const fixedPct = altoPct != null || medioPct != null;
  if (fixedPct) { altoPct ??= DEFAULT_ALTO_PCT; medioPct ??= DEFAULT_MEDIO_PCT; }
  let altoMin = fixedPct ? leaderScore * (altoPct / 100) : 0;
  let medioMin = fixedPct ? leaderScore * (medioPct / 100) : 0;
  const pending = [];

  const rankings = {};
  const buckets = { alto: [], medio: [], bajo: [] };
  const unmatched = [];

  for (const cli of d.clis || []) {
    if (cli.auth === false) continue;
    // Las variantes de razonamiento de un mismo modelo cuentan como uno solo, con el puntaje de su mejor variante.
    const best = new Map(); // modelo base -> { match, variants }
    for (const model of cli.models || []) {
      // Un alias se puntúa por la versión a la que apunta, no por la mejor de su familia.
      const match = matchModelToLeaderboard(cli.id, cli.modelMeta?.[model]?.id || model, bySlug);
      if (!match) {
        unmatched.push(`${cli.id}:${model}`);
        continue;
      }
      const base = baseModel(cli.id, model);
      const cur = best.get(base);
      if (!cur) best.set(base, { match, variants: [model] });
      else {
        cur.variants.push(model);
        if (match.rawScore > cur.match.rawScore) cur.match = match;
      }
    }
    for (const [base, { match, variants }] of best) {
      const spec = `${cli.id}:${base}`;
      rankings[spec] = {
        score: match.score,
        matched: match.matched,
        slug: match.slug,
        native: match.native,
        ...(match.old ? { old: true } : {}),
        ...(variants.length > 1 || variants[0] !== base ? { variants } : {}),
      };
      const q = quotaForSpec(d, spec);
      pending.push({
        spec,
        rawScore: match.rawScore,
        native: match.native,
        quotaPct: typeof q?.remainingPct === "number" ? q.remainingPct : -1,
      });
    }
  }
  let groupsFound = 0;
  if (!fixedPct) {
    const nc = naturalCutoffs(pending.map((x) => x.rawScore));
    altoMin = nc.altoMin; medioMin = nc.medioMin; groupsFound = nc.groups;
  }
  for (const x of pending) buckets[x.rawScore >= altoMin - 1e-9 ? "alto" : x.rawScore >= medioMin - 1e-9 ? "medio" : "bajo"].push(x);

  const byRank = (a, b) => {
    if (Math.abs(b.rawScore - a.rawScore) >= 0.05) return b.rawScore - a.rawScore;
    if (a.native !== b.native) return a.native ? -1 : 1;
    if (b.quotaPct !== a.quotaPct) return b.quotaPct - a.quotaPct;
    return a.spec.localeCompare(b.spec);
  };

  const rankedTiers = emptyTiers();
  for (const t of TIERS) {
    buckets[t].sort(byRank);
    rankedTiers[t] = buckets[t].map((x) => x.spec);
  }
  if (gid) {
    d.groupTiers ||= {};
    d.groupTiers[gid] = rankedTiers;
    // Si todavía no había clasificación base global, también la inicializamos para futuros grupos
    if (!d.classified) d.tiers = cleanTiersObj(rankedTiers);
  } else {
    d.tiers = rankedTiers;
  }
  d.rankings = rankings;
  keepLastScores(d, bySlug);
  d.rankedAt = new Date().toISOString();
  d.rankingSource = LEADERBOARD_URL;
  d.rankingLeader = { name: leader.name, score: Math.round(leaderScore * 10) / 10 };
  d.rankingCutoffs = {
    method: fixedPct ? "porcentaje" : "cortes naturales",
    ...(fixedPct ? { altoPct, medioPct } : { groups: groupsFound }),
    altoMin: Number.isFinite(altoMin) ? Math.round(altoMin * 10) / 10 : null,
    medioMin: Number.isFinite(medioMin) ? Math.round(medioMin * 10) / 10 : null,
  };
  writeRunners(d);

  const matchedCount = Object.keys(rankings).length;
  logDebug({
    src: "rank",
    op: "artificial_analysis",
    hiveId: gid,
    ok: true,
    ms: Date.now() - t0,
    meta: { matched: matchedCount, unmatched: unmatched.length, alto: rankedTiers.alto.length, medio: rankedTiers.medio.length, bajo: rankedTiers.bajo.length },
  });
  return { data: d, tiers: rankedTiers, matched: matchedCount, unmatched, leader: d.rankingLeader };
}

/* ---------- Clasificación manual o desde ranking ---------- */

/* ---------- Variantes de razonamiento en el nombre del modelo (agy) ---------- */

// agy expone cada modelo varias veces con el razonamiento en el nombre (gemini-4-neon-high, -low…).
// El planner los trata como un solo modelo y elige la variante según el razonamiento de la tarjeta.
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const VARIANT_CLIS = new Set(["agy"]);
const VARIANT_PREF = {
  low: ["low", "medium", "high", "xhigh", "max"],
  medium: ["medium", "high", "low", "xhigh", "max"],
  high: ["high", "xhigh", "max", "medium", "low"],
  max: ["xhigh", "max", "high", "medium", "low"],
  "": ["medium", "high", "low", "xhigh", "max"],
};

function baseModel(cliId, model) {
  return VARIANT_CLIS.has(cliId) ? String(model || "").replace(EFFORT_SUFFIX_RE, "") : String(model || "");
}

// Devuelve el nombre real que se le pasa al CLI: si `model` es un modelo base con variantes,
// la variante que mejor encaja con el razonamiento pedido (low|medium|high|max).
function resolveModel(cliObj, model, effEn = "") {
  if (!cliObj || !VARIANT_CLIS.has(cliObj.id) || !model || model === "default") return model;
  const list = cliObj.models || [];
  const variants = list.filter((m) => m !== model && baseModel(cliObj.id, m) === model);
  if (!variants.length) return model;
  for (const suf of VARIANT_PREF[effEn] || VARIANT_PREF[""]) {
    const v = variants.find((m) => m.toLowerCase().endsWith("-" + suf));
    if (v) return v;
  }
  return list.includes(model) ? model : variants[0];
}

function parseSpec(spec) {
  const s = String(spec || "").trim();
  const idx = s.indexOf(":");
  if (idx < 0) return { cli: s, model: "default", spec: `${s}:default` };
  const cli = s.slice(0, idx).trim();
  const model = s.slice(idx + 1).trim() || "default";
  return { cli, model, spec: `${cli}:${model}` };
}

function normalizeSpecList(d, specs) {
  const cliIds = new Set(d.clis.map((c) => c.id));
  const out = [];
  for (const raw of specs) {
    const { cli, spec } = parseSpec(raw);
    if (!cli) continue;
    if (cli === "pi" || (cliIds.size && !cliIds.has(cli))) {
      throw new Error(`CLI "${cli}" no detectado (disponibles: ${[...cliIds].join(", ")})`);
    }
    if (!out.includes(spec)) out.push(spec);
  }
  return out;
}

function setTier(tier, specs, { append = false, hiveId = "" } = {}) {
  if (!TIERS.includes(tier)) throw new Error(`Nivel "${tier}" inválido (usa: alto, medio, bajo)`);
  const d = readRunners();
  const gid = String(hiveId || "").trim();
  const target = gid ? (d.groupTiers[gid] ||= cleanTiersObj(d.tiers)) : d.tiers;
  if (specs.length === 1 && specs[0] === "clear") {
    target[tier] = [];
  } else {
    const next = normalizeSpecList(d, specs);
    target[tier] = append ? uniq([...(target[tier] || []), ...next]) : next;
  }
  return writeRunners(d);
}

function setAllTiers(tiersObj, { hiveId = "" } = {}) {
  const d = readRunners();
  const gid = String(hiveId || "").trim();
  const target = gid ? (d.groupTiers[gid] ||= cleanTiersObj(d.tiers)) : d.tiers;
  for (const t of TIERS) {
    if (Array.isArray(tiersObj[t])) target[t] = normalizeSpecList(d, tiersObj[t]);
  }
  return writeRunners(d);
}

/* ---------- Circuit breaker de cuotas y balanceo ---------- */

const QUOTA_RE = /\b(429|rate[ _-]?limit\w*|too many requests|quota[ _-]?exceeded|usage[ _-]?limit\w*|credit balance|requires? usage credits|insufficient_quota|overloaded_error|capacity|limit reached|hit your (?:\S+\s+)?limit|resets? (?:in|at|\d{1,2}(?::\d{2})?\s*(?:am|pm)))\b/i;

function isQuotaError(output, code = 1) {
  if (code === 0) return false;
  return QUOTA_RE.test(String(output || ""));
}

function parseCooldownMs(output, fallbackMin = 30) {
  const txt = String(output || "");
  // "in 2h 15m", "in 45 minutes", "retry after 120s"
  const hm = txt.match(/\b(?:in|after)\s+(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?|s)?)?\s*)?(?:(\d+)\s*s(?:ec(?:onds?|s)?)?)?/i);
  if (hm && (hm[1] || hm[2] || hm[3])) {
    const ms = ((+hm[1] || 0) * 3600 + (+hm[2] || 0) * 60 + (+hm[3] || 0)) * 1000;
    if (ms >= 10_000) return Math.min(ms, 24 * 3600 * 1000);
  }
  const retrySec = txt.match(/retry[- ]after[:\s]+(\d+)/i);
  if (retrySec) return Math.min(Math.max(+retrySec[1] * 1000, 60_000), 24 * 3600 * 1000);
  // «…when your monthly cycle ends on 12/23/2026» / «resets on 2026-12-23»: límites mensuales (días).
  const day = txt.match(/\b(?:ends|resets?|renews?)\s+on\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\b/i) || txt.match(/\b(?:ends|resets?|renews?)\s+on\s+(\d{4})-(\d{2})-(\d{2})\b/i);
  if (day) {
    const [y, mo, dd] = day[1].length === 4 ? [+day[1], +day[2], +day[3]] : [+day[3], +day[1], +day[2]];
    const delta = Date.UTC(y, mo - 1, dd, 23, 59) - Date.now();
    if (delta > 60_000 && delta < 32 * 24 * 3600 * 1000) return delta;
  }
  const iso = txt.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z/);
  if (iso) {
    const delta = Date.parse(iso[0]) - Date.now();
    if (delta > 30_000 && delta < 24 * 3600 * 1000) return delta;
  }
  // "resets 4:40am (UTC)" / "resets at 11pm UTC" (Claude Code 5h limit)
  const utcClock = txt.match(/\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(?utc\)?/i);
  if (utcClock) {
    let h = parseInt(utcClock[1], 10) % 12;
    if (utcClock[3].toLowerCase() === "pm") h += 12;
    const m = parseInt(utcClock[2] || "0", 10);
    const now = new Date();
    let target = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, m);
    if (target <= Date.now()) target += 24 * 3600 * 1000;
    const delta = target - Date.now();
    if (delta > 30_000 && delta < 24 * 3600 * 1000) return delta;
  }
  // Modelo que el plan no incluye (se paga con créditos aparte): reintentar cada media hora no sirve.
  if (/requires? usage credits/i.test(txt)) return 24 * 3600 * 1000;
  return Math.max(1, fallbackMin) * 60 * 1000;
}

function getRunnerState(d, spec) {
  const key = parseSpec(spec).spec;
  d.state[key] ||= { status: "ready", cooldownUntil: null, reason: "", runs: 0, failures: 0, lastUsed: null, lastDurationMs: null };
  return d.state[key];
}

function markCooldown(spec, { reason = "rate_limit", minutes = null, output = "" } = {}) {
  const d = readRunners();
  const key = parseSpec(spec).spec;
  const st = getRunnerState(d, key);
  const ms = minutes != null ? Math.max(1, Number(minutes)) * 60 * 1000 : parseCooldownMs(output, 30);
  st.status = "cooldown";
  st.cooldownUntil = new Date(Date.now() + ms).toISOString();
  if (reason === "quota" && learnQuotaExhausted(d, key, output, ms > 24 * 3600 * 1000 ? st.cooldownUntil : "")) {
    // Grok no se reinicia cada 5h: la cuota del grupo vuelve en el ciclo mensual.
    const g = quotaForSpec(d, key);
    if (g?.resetAt && Date.parse(g.resetAt) > Date.parse(st.cooldownUntil)) st.cooldownUntil = new Date(Date.parse(g.resetAt)).toISOString();
  }
  st.reason = reason;
  st.failures = (st.failures || 0) + 1;
  writeRunners(d);
  return { spec: key, cooldownUntil: st.cooldownUntil, minutes: Math.round((Date.parse(st.cooldownUntil) - Date.now()) / 60000) };
}

function markReady(spec) {
  const d = readRunners();
  const key = parseSpec(spec).spec;
  const st = getRunnerState(d, key);
  st.status = "ready";
  st.cooldownUntil = null;
  st.reason = "";
  // Reactivar a mano también levanta el agotamiento aprendido de su grupo (todos los terceros de grok
  // vuelven juntos), y la pausa de los demás modelos de ese grupo, que venía del mismo error.
  const { cli, model } = parseSpec(key);
  const c = (d.clis || []).find((x) => x.id === cli);
  const cleared = (c?.quota || []).filter((q) => q.learned && quotaApplies(cli, model, q));
  if (cleared.length) {
    c.quota = c.quota.filter((q) => !cleared.includes(q));
    if (cleared.some((q) => q.group === GROK_OTHER_GROUP)) writeShared({ out: false, at: new Date().toISOString() });
    for (const [k, other] of Object.entries(d.state || {})) {
      const o = parseSpec(k);
      if (o.cli === cli && other.status === "cooldown" && other.reason === "quota" && cleared.some((q) => quotaApplies(cli, o.model, q))) {
        other.status = "ready"; other.cooldownUntil = null; other.reason = "";
      }
    }
  }
  return writeRunners(d);
}

function markRunResult(spec, { ok, durationMs }) {
  const d = readRunners();
  const key = parseSpec(spec).spec;
  const st = getRunnerState(d, key);
  st.runs = (st.runs || 0) + 1;
  st.lastUsed = new Date().toISOString();
  st.lastDurationMs = durationMs || null;
  if (!ok) st.failures = (st.failures || 0) + 1;
  return writeRunners(d);
}

// Entre los modelos a menos de este % del mejor disponible del nivel, reparte por carga de CLI.
const SPREAD_PCT = 10;
// Intérpretes a la vez por CLI (una cuenta): más allá, la cuenta se agota antes y da más 429.
const MAX_PER_CLI = Number(process.env.PLANNER_MAX_PER_CLI) || 3;
// Las tareas largas piden este margen en las ventanas cortas (5h) para no cortarse a la mitad.
const LONG_TASK_MIN_5H = 30;

function runnerEligible(d, cliMap, p, { excluded, threshold, long = false }) {
  if (excluded.has(p.spec)) return false;
  const cli = cliMap.get(p.cli);
  if (!cli || cli.auth === false) return false;
  const known = (cli.models || []).some((m) => m === p.model || baseModel(p.cli, m) === p.model);
  if (!known && p.model !== "default") return false;
  const st = d.state[p.spec];
  if (st && st.status === "cooldown" && st.cooldownUntil && Date.parse(st.cooldownUntil) > Date.now()) return false;
  const q = quotaForSpec(d, p.spec);
  if (q && !q.payAsYouGo && q.remainingPct < threshold) return false;
  if (long && q && !q.payAsYouGo && (q.windows || []).some((w) => /^5h$/.test(w.window) && !w.payAsYouGo && typeof w.remainingPct === "number" && w.remainingPct < LONG_TASK_MIN_5H)) return false;
  return true;
}

// Elige a quién mandar una tarjeta.
// 1. Si la tarjeta trae modelos preferidos (los elige el compositor), el primero de ellos con cuota.
// 2. Si no, entre los modelos a menos de SPREAD_PCT % del mejor con cuota de su nivel, el del CLI con
//    menos intérpretes corriendo (si empatan, el de más cuota; luego el mejor del ranking), sin pasar
//    de MAX_PER_CLI por CLI. Si su nivel no tiene ninguno así, prueba igual en los niveles superiores
//    (nunca en uno inferior) y, si tampoco, cualquier modelo de su nivel. Las tareas largas piden
//    además LONG_TASK_MIN_5H % en la ventana de 5 h. Si nada cumple, relaja el tope y el margen
//    antes de dejar la tarjeta esperando.
function pickRunner(tier, { exclude = [], excludeClis = [], allowFallbackTier = false, inFlight = {}, minQuotaPct = null, hiveId = "", prefer = [], spread = true, long = false, sameModelAs = "" } = {}) {
  const d = readRunners();
  if (expireCooldowns(d)) writeRunners(d);
  const cliMap = new Map(d.clis.map((c) => [c.id, c]));
  const excluded = new Set(exclude.map((s) => parseSpec(s).spec));
  const exclClis = new Set(excludeClis.filter(Boolean));
  const threshold = minQuotaPct != null ? Number(minQuotaPct) : (d.minQuotaPct ?? DEFAULT_MIN_QUOTA_PCT);
  const tiers = getTiersForGroup(d, hiveId);
  const tierOf = (spec) => TIERS.find((t) => (tiers[t] || []).includes(spec)) || "";
  const cliLoad = (cliId) => Object.entries(inFlight).reduce((n, [spec, k]) => n + (parseSpec(spec).cli === cliId ? k : 0), 0);
  const quotaPct = (spec) => { const q = quotaForSpec(d, spec); return !q ? 50 : q.payAsYouGo ? 100 : q.remainingPct; };
  const result = (p, t, extra = {}) => ({ ...p, tier: t, cliObj: cliMap.get(p.cli), quota: quotaForSpec(d, p.spec), ranking: d.rankings?.[p.spec] || null, ...extra });
  const opts = { excluded, threshold, long };
  // Si algún CLI se quedó sin cuota a mitad de esta tarjeta, prioriza otro CLI.
  const avoidExhausted = (list) => { const other = exclClis.size ? list.filter((p) => !exclClis.has(p.cli)) : list; return other.length ? other : list; };

  const preferred = avoidExhausted(prefer.map((raw) => parseSpec(raw)).filter((p) => runnerEligible(d, cliMap, p, { ...opts, long: false })));
  if (preferred.length) return result(preferred[0], tierOf(preferred[0].spec) || tier, { preferred: true });

  // Relevo sin lista del compositor: primero el mismo modelo por otro CLI (otra cuenta con cuota),
  // para que quien sigue piense igual que el anterior. El ranking identifica el modelo en todos los CLIs.
  const slug = sameModelAs ? d.rankings?.[parseSpec(sameModelAs).spec]?.slug : "";
  if (slug) {
    const all = [...new Set(TIERS.flatMap((t) => tiers[t] || []))].map((raw) => parseSpec(raw));
    const same = avoidExhausted(all.filter((p) => p.spec !== parseSpec(sameModelAs).spec && d.rankings?.[p.spec]?.slug === slug && runnerEligible(d, cliMap, p, { ...opts, long: false })));
    const ranked = same.map((p) => ({ p, load: cliLoad(p.cli), q: quotaPct(p.spec) }))
      .sort((a, b) => (a.load >= MAX_PER_CLI) - (b.load >= MAX_PER_CLI) || a.load - b.load || b.q - a.q);
    if (ranked.length) return result(ranked[0].p, tierOf(ranked[0].p.spec) || tier, { sameModel: true });
  }

  const order = allowFallbackTier
    ? (tier === "bajo" ? ["bajo", "medio", "alto"] : tier === "medio" ? ["medio", "alto"] : ["alto"])
    : [tier];
  const score = (p) => d.rankings?.[p.spec]?.score;
  // mode "near": solo los cercanos al mejor del nivel; "any": cualquiera del nivel.
  // En un relevo, «cercano» se mide contra el modelo al que se releva, para no bajar de calidad a mitad de tarea.
  const refScore = sameModelAs ? d.rankings?.[parseSpec(sameModelAs).spec]?.score : undefined;
  const choose = (pool, mode) => {
    const poolTop = score(pool[0]);
    const top = typeof refScore === "number" && typeof poolTop === "number" ? Math.max(refScore, poolTop) : poolTop;
    const near = typeof top === "number"
      ? pool.filter((p, i) => (i === 0 && top === poolTop) || (typeof score(p) === "number" && score(p) >= top * (1 - SPREAD_PCT / 100)))
      : pool.slice(0, 3);
    const list = (mode === "near" ? near : pool).filter((p) => !capped || cliLoad(p.cli) < MAX_PER_CLI);
    return list.map((p) => ({ p, i: pool.indexOf(p), load: cliLoad(p.cli), q: quotaPct(p.spec) }))
      .sort((a, b) => a.load - b.load || b.q - a.q || a.i - b.i)[0]?.p;
  };
  // De más a menos exigente: tope por CLI y margen para tareas largas → solo tope → solo margen → nada.
  // Así la tarjeta nunca se queda esperando por estas preferencias.
  let capped = spread;
  const passes = [[true, long], [true, false], [false, long], [false, false]].filter(([c, l], i, all) =>
    (spread || !c) && (long || !l) && all.findIndex(([c2, l2]) => c2 === c && l2 === l) === i);
  for (const [cap, lng] of passes) {
    capped = cap;
    const o = { ...opts, long: lng };
    // Primero un modelo cercano al mejor en su nivel o en los superiores; solo después uno más flojo de su nivel.
    for (const mode of spread ? ["near", "any"] : ["near"]) {
      for (const t of mode === "near" ? order : [tier]) {
        // tiers[t] ya viene ordenado por ranking (#1, #2, #3…).
        const pool = avoidExhausted((tiers[t] || []).map((raw) => parseSpec(raw)).filter((p) => runnerEligible(d, cliMap, p, o)));
        if (!pool.length) continue;
        if (!spread) return result(pool[0], t);
        // Un corte entre niveles puede caer entre modelos casi iguales: en «near» también cuentan los de
        // niveles inferiores que estén dentro del margen del mejor (choose() filtra por puntaje).
        if (mode === "near") {
          const seen = new Set(pool.map((p) => p.spec));
          for (const lt of TIERS.slice(TIERS.indexOf(t) + 1))
            for (const raw of tiers[lt] || []) {
              const p = parseSpec(raw);
              if (!seen.has(p.spec) && runnerEligible(d, cliMap, p, o)) { seen.add(p.spec); pool.push(p); }
            }
          pool.splice(0, pool.length, ...avoidExhausted(pool));
        }
        const pick = choose(pool, mode);
        if (pick) return result(pick, t);
      }
    }
  }
  return null;
}

// Resumen del pool para que el compositor elija modelos por tarjeta: puntaje, cuota y velocidad real.
function poolSummary({ hiveId = "", perTier = 8 } = {}) {
  const d = readRunners();
  const tiers = getTiersForGroup(d, hiveId);
  const cliMap = new Map(d.clis.map((c) => [c.id, c]));
  const threshold = d.minQuotaPct ?? DEFAULT_MIN_QUOTA_PCT;
  const opts = { excluded: new Set(), threshold };
  const lines = [];
  for (const t of TIERS) {
    const rows = (tiers[t] || []).map((raw) => parseSpec(raw)).filter((p) => runnerEligible(d, cliMap, p, opts)).slice(0, perTier).map((p) => {
      const r = d.rankings?.[p.spec];
      const q = quotaForSpec(d, p.spec);
      const st = d.state?.[p.spec];
      const bits = [
        typeof r?.score === "number" ? `puntaje ${r.score}` : "",
        q ? (q.payAsYouGo ? "cuota de pago" : `cuota ${q.remainingPct}%`) : "",
        st?.runs ? `${st.runs} usos${st.lastDurationMs ? `, última ${Math.round(st.lastDurationMs / 60000)} min` : ""}` : "",
        r?.variants ? "razonamiento según la tarjeta" : "",
      ].filter(Boolean).join(", ");
      const ver = versionLabel(d, p.spec);
      return `${p.spec}${ver ? ` = ${ver}` : ""} (${bits})`;
    });
    if (rows.length) lines.push(`${t}: ${rows.join(" · ")}`);
  }
  return lines.join("\n");
}

/* ---------- Adaptador headless por CLI (con nivel de razonamiento configurable) ---------- */

// El worktree no basta: pnpm escribe en su store global y el intérprete en plan/data (tablero).
function codexWritableRoots() {
  const home = process.env.HOME || "";
  const roots = [path.join(__dirname, "data")];
  if (home) roots.push(path.join(home, ".local/share/pnpm"), path.join(home, ".cache/pnpm"), path.join(home, ".cache/ms-playwright"));
  return roots;
}

function buildCommand(cliObj, model, prompt, { effort = "" } = {}) {
  const m = model && model !== "default" ? model : "";
  const bin = cliObj.bin || cliObj.id;
  const effNorm = normEffort(effort);
  const effEn = effNorm ? EFFORT_TO_EN[effNorm] : "";
  switch (cliObj.id) {
    case "claude":
      return {
        bin,
        args: [
          "-p", prompt,
          ...(m ? ["--model", m] : []),
          ...(effEn ? ["--effort", effEn] : []),
          "--permission-mode", "bypassPermissions",
          "--no-session-persistence",
        ],
      };
    case "gemini":
      return {
        bin,
        args: ["-p", prompt, ...(m ? ["-m", m] : []), "-y"],
      };
    case "codex":
      return {
        bin,
        args: [
          "exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "--ephemeral",
          "-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(codexWritableRoots())}`,
          "-c", "sandbox_workspace_write.network_access=true",
          ...(m ? ["-m", m] : []),
          ...(effEn ? ["-c", `model_reasoning_effort="${effEn === "max" ? "high" : effEn}"`] : []),
          prompt,
        ],
      };
    case "opencode":
      return {
        bin,
        args: ["run", ...(m ? ["-m", m] : []), prompt],
      };
    case "grok":
      return {
        bin,
        args: [
          "-p", prompt,
          ...(m ? ["-m", m] : []),
          ...(effEn ? ["--effort", effEn] : []),
          "--always-approve", "--no-memory", "--no-subagents",
        ],
      };
    case "agy":
      return {
        bin,
        args: [
          "-p", prompt,
          ...(m ? ["--model", resolveModel(cliObj, m, effEn)] : []),
          // Si el modelo ya trae el esfuerzo en el nombre (p. ej. gemini-4-neon-xhigh), agy rechaza --effort.
          ...(effEn && !EFFORT_SUFFIX_RE.test(resolveModel(cliObj, m, effEn)) ? ["--effort", effEn] : []),
          "--dangerously-skip-permissions",
        ],
      };
    default:
      if (Array.isArray(cliObj.argsTemplate)) {
        return {
          bin,
          args: cliObj.argsTemplate
            .map((a) => a.replace(/\{prompt\}/g, prompt).replace(/\{model\}/g, m).replace(/\{effort\}/g, effEn))
            .filter((a) => a !== ""),
        };
      }
      return { bin, args: ["-p", prompt] };
  }
}

/* ---------- Salida legible para consola / agentes ---------- */

function formatSummary(d, { raw = false, hiveId = "" } = {}) {
  const lines = [];
  if (!d.clis.length) {
    return "Sin CLIs detectados. Ejecuta: node plan/cli.js scan";
  }
  const tiers = getTiersForGroup(d, hiveId);
  const classified = isClassifiedForGroup(d, hiveId);
  const totalModels = d.clis.reduce((n, c) => n + (c.models || []).length, 0);
  const unc = unclassifiedReport(d, { hiveId });
  const threshold = d.minQuotaPct ?? DEFAULT_MIN_QUOTA_PCT;
  const rankInfo = d.rankedAt ? ` · ranking ${d.rankedAt.slice(0, 16).replace("T", " ")}` : "";
  const grpInfo = hiveId ? ` · grupo ${hiveId}` : "";
  lines.push(`# Runners${grpInfo} · escaneado ${(d.scannedAt || "nunca").slice(0, 16).replace("T", " ")} · cuotas ${(d.quotaCheckedAt || "nunca").slice(11, 16) || "nunca"}${rankInfo} · ${d.clis.length} CLIs, ${totalModels} modelos · cuota mín ${threshold}%`);
  if (d.rankingLeader && d.rankingCutoffs) {
    lines.push(`  Artificial Analysis · líder ${d.rankingLeader.name} (${d.rankingLeader.score}) · alto ≥${d.rankingCutoffs.altoMin} · medio ≥${d.rankingCutoffs.medioMin}${d.rankingCutoffs.method === "cortes naturales" ? " (cortes naturales del pool)" : ""}`);
  }

  if (!classified && totalModels > 0) {
    lines.push(`\n⚠ Sin clasificar todavía (${unc.missingModelsCount} modelos detectados).`);
    lines.push(`  Clasifica automáticamente por ranking con: node plan/cli.js rank${hiveId ? " --grupo " + hiveId : ""}`);
  } else if (unc.missingClis.length) {
    lines.push(`\n⚠ CLIs autenticados sin modelos en el ranking: ${unc.missingClis.join(", ")} (puedes añadirlos a mano con 'tier' o 'classify').`);
  }

  if (!classified || raw) {
    lines.push(classified ? "\n## Inventario bruto (CLIs y modelos)" : "\n## Inventario bruto (sin clasificar)");
    for (const c of d.clis) {
      lines.push(`- ${c.id} (${c.name} · bin: ${c.bin} · ${c.auth ? "auth ok" : "sin auth"} · ${c.version || ""})`);
      if (c.quota?.length) {
        lines.push(`  cuota: ${c.quota.map((q) => `${q.group} (${q.window}) ${q.remainingPct}%${q.payAsYouGo ? " +PAYG" : ""}`).join(" · ")}`);
      }
      lines.push(`  modelos (${c.models.length}): ${c.models.map((m) => { const v = versionLabel(d, `${c.id}:${m}`); return v ? `${m} (${v})` : m; }).join(", ")}`);
    }
  }

  if (classified) {
    lines.push("\n## Tiers por orden de prioridad (#1 = preferido con cuota)");
    for (const t of TIERS) {
      const items = (tiers[t] || []).map((spec, idx) => {
        const st = d.state[spec];
        const q = quotaForSpec(d, spec);
        const rk = d.rankings?.[spec];
        const scoreTag = rk ? ` [${rk.score}]` : "";
        const qTag = q ? ` · ${q.remainingPct}%` : "";
        const ver = versionLabel(d, spec);
        const prefix = `#${idx + 1} ${spec}${ver ? ` (${ver})` : ""}${scoreTag}`;
        if (st && st.status === "cooldown" && st.cooldownUntil) {
          const until = st.cooldownUntil.slice(11, 16) + " UTC";
          return `${prefix} (cooldown hasta ${until})`;
        }
        if (q && !q.payAsYouGo && q.remainingPct < threshold) {
          return `${prefix} (cuota baja ${q.remainingPct}% < ${threshold}%, omitido)`;
        }
        return `${prefix} (ready${qTag}${st && st.runs ? ` · ${st.runs} usos` : ""})`;
      });
      lines.push(`- ${t.padEnd(5)}: ${items.length ? items.join(" · ") : "(vacío)"}`);
    }
  }
  return lines.join("\n");
}

if (require.main === module) {
  (async () => {
    const [cmd = "list", ...args] = process.argv.slice(2);
    if (cmd === "scan") {
      const quiet = args.includes("--quiet");
      const d = await scan();
      const total = d.clis.reduce((n, c) => n + c.models.length, 0);
      if (quiet) {
        const names = d.clis.map((c) => `${c.id}(${c.models.length})`).join(", ") || "ninguno";
        console.log(`CLIs detectados: ${names} (${total} modelos en ${path.relative(process.cwd(), RUNNERS_FILE)})`);
      } else {
        console.log(formatSummary(d, { raw: true }));
      }
      return;
    }
    if (cmd === "rank") {
      const res = await rankFromLeaderboard();
      console.log(`✓ Ranking actualizado (${res.matched} modelos clasificados, ${res.unmatched.length} sin puntaje omitidos · líder ${res.leader.name} ${res.leader.score})`);
      console.log(formatSummary(res.data));
      return;
    }
    if (cmd === "list") {
      const d = readRunners();
      console.log(formatSummary(d, { raw: args.includes("--raw") }));
      return;
    }
    if (cmd === "tier") {
      const [nivel, ...specs] = args;
      if (!nivel || !specs.length) { console.error("Uso: runners.js tier <alto|medio|bajo> <cli:modelo>…"); process.exit(1); }
      const d = setTier(nivel, specs);
      console.log(`✓ tier ${nivel}: ${d.tiers[nivel].join(", ") || "(vacío)"}`);
      return;
    }
    if (cmd === "cooldown") {
      const spec = args[0];
      const mins = args[1] && /^\d+$/.test(args[1]) ? +args[1] : 30;
      if (!spec) { console.error("Uso: runners.js cooldown <cli:modelo> [minutos]"); process.exit(1); }
      const r = markCooldown(spec, { minutes: mins, reason: "manual" });
      console.log(`✓ ${r.spec} en cooldown ${r.minutes} min (hasta ${r.cooldownUntil})`);
      return;
    }
    if (cmd === "ready") {
      const spec = args[0];
      if (!spec) { console.error("Uso: runners.js ready <cli:modelo>"); process.exit(1); }
      markReady(spec);
      console.log(`✓ ${parseSpec(spec).spec} marcado como ready`);
      return;
    }
    console.error("Comandos: scan, rank, list [--raw], tier <alto|medio|bajo> <cli:modelo>…, cooldown, ready");
    process.exit(1);
  })().catch((e) => { console.error("✗ " + e.message); process.exit(1); });
}

module.exports = {
  RUNNERS_FILE, DEFAULT_MIN_QUOTA_PCT, LEADERBOARD_URL, DEFAULT_ALTO_PCT, DEFAULT_MEDIO_PCT,
  scan, refreshQuotas, quotaForSpec, quotaSummary, unclassifiedReport, ingestQuotaFromOutput, storeCliQuota,
  fetchLeaderboard, rankFromLeaderboard, naturalCutoffs, isNativeCliForModel, matchModelToLeaderboard,
  readRunners, writeRunners, getTiersForGroup, isClassifiedForGroup, initGroupTiers, deleteGroupTiers,
  parseSpec, setTier, setAllTiers,
  pickClaudeModels, versionLabel, syncGrokOthers, buildSlugIndex, addLastScores, keepLastScores,
  isQuotaError, parseCooldownMs, markCooldown, markReady, markRunResult, pickRunner, poolSummary,
  baseModel, resolveModel,
  buildCommand, formatSummary,
};
