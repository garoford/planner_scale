// Historial de cambios hechos desde General (sin orquestación).
// Antes de cada turno se toma una foto del estado git del proyecto; al terminar se compara y, si el turno
// cambió archivos, se añade una línea a data/historial.jsonl. Ese archivo viaja con el repo (lo ve el equipo).
// Sin git no hay historial. Sin dependencias: puro Node estándar.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { DATA_DIR } = require("./store");

const HISTORY_FILE = path.join(DATA_DIR, "historial.jsonl");
const REPO_ROOT = path.resolve(__dirname, "..");
const MAX_HASH_BYTES = 8 * 1024 * 1024; // archivos más grandes se comparan por tamaño y fecha
const MAX_NUMSTAT = 80;                 // archivos con conteo de líneas por entrada
const MAX_FILES = 400;                  // archivos guardados por entrada

function git(args, { input, cwd = REPO_ROOT } = {}) {
  const r = spawnSync("git", args, { cwd, input, encoding: "utf8", timeout: 8000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

let topCache = null;
function topLevel() {
  if (topCache !== null) return topCache;
  const out = git(["rev-parse", "--show-toplevel"]);
  topCache = out ? out.trim() : "";
  return topCache;
}

// Rutas que nunca cuentan: los datos del planner (chats, muro, worktrees…).
function ignored(rel, top) {
  const dataRel = path.relative(top, DATA_DIR).split(path.sep).join("/");
  return rel === dataRel || rel.startsWith(dataRel + "/");
}

function dirtyPaths(top) {
  const out = git(["status", "--porcelain=v1", "-z", "-uall", "--no-renames"], { cwd: top });
  if (out == null) return null;
  const parts = out.split("\0");
  const paths = [];
  for (const p of parts) {
    if (p.length < 4) continue;
    const rel = p.slice(3);
    if (!ignored(rel, top)) paths.push(rel);
  }
  return paths;
}

// blob de cada archivo tal como está ahora en disco (null si no existe)
function hashWorking(top, rels) {
  const res = new Map(), toHash = [];
  for (const rel of rels) {
    let st = null;
    try { st = fs.lstatSync(path.join(top, rel)); } catch {}
    if (!st || st.isDirectory()) res.set(rel, null);
    else if (!st.isFile() || st.size > MAX_HASH_BYTES) res.set(rel, `big:${st.size}:${st.mtimeMs}`);
    else toHash.push(rel);
  }
  if (toHash.length) {
    const out = git(["hash-object", "-w", "--stdin-paths"], { cwd: top, input: toHash.join("\n") + "\n" });
    const lines = out ? out.trim().split("\n") : [];
    toHash.forEach((rel, i) => res.set(rel, lines[i] || null));
  }
  return res;
}

function treeBlobs(top, rev, rels) {
  const res = new Map();
  if (!rev) return res;
  for (let i = 0; i < rels.length; i += 200) {
    const out = git(["ls-tree", "-r", "-z", rev, "--", ...rels.slice(i, i + 200)], { cwd: top });
    if (!out) continue;
    for (const line of out.split("\0")) {
      const m = line.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/);
      if (m) res.set(m[2], m[1]);
    }
  }
  return res;
}

const headRev = (top) => (git(["rev-parse", "--verify", "-q", "HEAD"], { cwd: top }) || "").trim();

// Foto antes del turno: HEAD y blob de cada archivo con cambios sin commitear.
function snapshot() {
  try {
    const top = topLevel();
    if (!top) return null;
    const rels = dirtyPaths(top);
    if (!rels) return null;
    return { top, head: headRev(top), dirty: hashWorking(top, rels) };
  } catch { return null; }
}

let emptyBlob = "";
function numstat(top, a, b) {
  if (!emptyBlob) emptyBlob = (git(["hash-object", "-w", "--stdin"], { cwd: top, input: "" }) || "").trim();
  const x = a || emptyBlob, y = b || emptyBlob;
  if (!x || !y || x.startsWith("big:") || y.startsWith("big:")) return null;
  const out = git(["diff", "--numstat", x, y], { cwd: top });
  const m = out && out.match(/^(\d+|-)\t(\d+|-)/);
  if (!m) return null;
  return m[1] === "-" ? { bin: true } : { add: +m[1], del: +m[2] };
}

// Qué archivos cambió el turno respecto a la foto (los que ya estaban sucios y no se tocaron no cuentan).
function changesSince(before, { includeCommits = true } = {}) {
  if (!before) return [];
  const { top } = before;
  const after = dirtyPaths(top);
  if (!after) return [];
  const headNow = headRev(top);
  const cand = new Set([...before.dirty.keys(), ...after]);
  if (includeCommits && before.head && headNow && headNow !== before.head) {
    const out = git(["diff", "--name-only", "-z", "--no-renames", before.head, headNow], { cwd: top });
    for (const rel of (out || "").split("\0")) if (rel && !ignored(rel, top)) cand.add(rel);
  }
  const rels = [...cand];
  const afterSet = new Set(after);
  const nowDirty = hashWorking(top, rels.filter((r) => afterSet.has(r)));
  const headBefore = treeBlobs(top, before.head, rels.filter((r) => !before.dirty.has(r)));
  const headAfter = treeBlobs(top, headNow, rels.filter((r) => !afterSet.has(r)));
  const files = [];
  for (const rel of rels.sort()) {
    const a = before.dirty.has(rel) ? before.dirty.get(rel) : headBefore.get(rel) || null;
    const b = afterSet.has(rel) ? nowDirty.get(rel) : headAfter.get(rel) || null;
    if (a === b) continue;
    const f = { path: rel, st: !a ? "A" : !b ? "D" : "M" };
    if (files.length < MAX_NUMSTAT) Object.assign(f, numstat(top, a, b) || {});
    files.push(f);
    if (files.length >= MAX_FILES) break;
  }
  return files;
}

// Primera línea con contenido; los títulos markdown («## Listo») solo si no hay otra cosa.
const firstLine = (s, n) => {
  const raw = String(s || "").split("\n").filter((l) => !/^\s*(```|\|)/.test(l));
  const clean = (l) => l.replace(/^[#>*\-\s\d.]+/, "").replace(/[*_`]/g, "").trim();
  const line = clean(raw.find((l) => !/^\s*#/.test(l) && clean(l).length > 2) || raw.find((l) => clean(l).length > 2) || "");
  return line.length > n ? line.slice(0, n - 1).trimEnd() + "…" : line;
};

let authorCache = null;
function author() {
  if (authorCache !== null) return authorCache;
  authorCache = (git(["config", "user.name"]) || "").trim();
  return authorCache;
}

function nextId() {
  return "h" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
}

// Registra el turno si cambió algo. Devuelve la entrada o null.
function recordTurn(before, { chat = "", chatName = "", msg = "", runner = "", request = "", reply = "", ok = true, aborted = false, includeCommits = true } = {}) {
  try {
    const files = changesSince(before, { includeCommits });
    if (!files.length) return null;
    const entry = {
      id: nextId(),
      ts: new Date().toISOString(),
      by: author(),
      runner,
      chat, chatName, msg,
      request: firstLine(request, 160),
      summary: firstLine(reply, 220),
      ...(aborted ? { aborted: true } : !ok ? { error: true } : {}),
      files,
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(HISTORY_FILE, JSON.stringify(entry) + "\n", "utf8");
    return entry;
  } catch { return null; }
}

function readHistory({ limit = 300 } = {}) {
  let txt = "";
  try { txt = fs.readFileSync(HISTORY_FILE, "utf8"); } catch { return []; }
  const out = [];
  for (const line of txt.split("\n")) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (e && e.id && Array.isArray(e.files)) out.push(e); } catch {}
  }
  out.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return limit > 0 ? out.slice(0, limit) : out;
}

module.exports = { HISTORY_FILE, snapshot, recordTurn, readHistory, isGit: () => !!topLevel() };
