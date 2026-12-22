#!/usr/bin/env node
// CLI del plan para agentes de IA. Lee/escribe plan/data/plan.json con lock atómico.
// La página abierta se actualiza sola (el servidor avisa del cambio).
//
//   node plan/cli.js [--plan <id>]       resumen compacto de todo el plan (con --plan, el tablero de ese plan)
//   node plan/cli.js plan "Nombre"       crea un plan (frente de trabajo: un servicio, una funcionalidad…)
//   node plan/cli.js ver <id>            detalle de una tarjeta / flujo / decisión (c7, fl1, d1)
//   node plan/cli.js mover <id> <col>    mueve una tarjeta de columna (id o nombre: curso, hecho…)
//   node plan/cli.js check <id> <n|texto> [off]   marca (o desmarca) un paso del checklist
//   node plan/cli.js paso <id> "texto"   añade un paso al checklist
//   node plan/cli.js nota <id> "texto"   añade una línea a las notas (tarjeta, flujo o decisión)
//   node plan/cli.js nueva "título" --col <listo|definir|ideas…> [--area back] [--fase f1] [--prio alta]
//        [--tier alto|medio|bajo] [--effort bajo|medio|alto|max] [--minutos N] [--modelos cli:modelo,…] [--deps c1,c2] [--scope src/a/**,src/b/**] [--nota "…"] [--flujo fl1] [--plan pagos]
//   node plan/cli.js decidir "decisión" [--por "motivo"] [--area id] [--ref enlace|ruta] [--tarjeta c7]
//   node plan/cli.js adjuntar <id> "ruta" ["ruta"…]   adjunta capturas o PDF a una tarjeta
//   node plan/cli.js ampliar <id> <ruta> […] --por "motivo"   un intérprete pide un archivo fuera de su scope
//   node plan/cli.js limpiar             borra los adjuntos que ya no usa ninguna tarjeta
//   node plan/cli.js validar             comprueba el plan (referencias, columnas, dependencias, ciclos…)
//   node plan/cli.js set <id> <campo> "valor"   cambia un campo (title, area, phase, priority, tier, effort, modelos, depends, scope…)
//
// Orquestación (grupos, ejecución paralela, tablero compartido y runners):
//   node plan/cli.js orquestacion "Nombre" [cli:modelo] [--plan id] [--max N] [--test "cmd"] [--resumen "…"]   crea un grupo con su compositor y configuración
//   node plan/cli.js scan                barrido bruto de CLIs instalados y modelos (sin clasificar)
//   node plan/cli.js rank [--grupo id]   clasifica y ordena tiers según Artificial Analysis
//   node plan/cli.js runners [--raw] [--grupo id]   estado de tiers/cuotas (o inventario bruto)
//   node plan/cli.js tier <alto|medio|bajo> <cli:modelo>… [--grupo id]   clasifica modelos en un nivel (o "clear")
//   node plan/cli.js cooldown <cli:modelo> [min]            marca un runner en pausa por cuota
//   node plan/cli.js ready <cli:modelo>                     reactiva un runner en cooldown
//   node plan/cli.js board [--limit 30] [--tarjeta c7]      muestra el muro append-only y holds activos
//   node plan/cli.js historial [--limit 20] [--buscar txt]  cambios de archivos hechos desde General
//   node plan/cli.js post <tipo> "msg" [--tarjeta c7] [--agente id]   publica en board.jsonl
//   node plan/cli.js hold [c7] "motivo"                     detiene una tarjeta o toda la colmena
//                    [--espera ruta1,ruta2]                 …hasta que se integre la tarjeta que tiene esas rutas
//   node plan/cli.js unhold [c7]                            libera un hold activo
//   node plan/cli.js swarm [opciones]                       ejecuta tarjetas en paralelo con git worktrees
const fs = require("fs");
const path = require("path");
const { FILES, FILE_TYPES, MAX_FILE, fileName } = require("./files");
const {
  TIERS, EFFORTS, normEffort, BOARD_KINDS,
  withLock, getLastLockWaitMs, readPlan, writePlanAtomic,
  appendBoard, readBoard, activeHolds, hasCycle, scopesOverlap, WORKTREES_DIR,
  logDebug, readDebug, clearDebug, summarizeDebug,
} = require("./store");
const runners = require("./runners");

const CLI_START = Date.now();
const RAW_ARGV = process.argv.slice(2);
let _dbgLogged = false;
function extractCardRef(arr) {
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] === "--tarjeta" && arr[i + 1]) return arr[i + 1];
    if (/^c\d+$/i.test(arr[i])) return arr[i];
  }
  return "";
}
function recordCli(ok, error = "", extra = {}) {
  if (_dbgLogged || cmd === "debug") return;
  _dbgLogged = true;
  const compactArgs = RAW_ARGV.slice(1).map((a) => (a.length > 80 ? a.slice(0, 77) + "…" : a)).slice(0, 8);
  logDebug({
    src: "cli",
    op: cmd,
    ok,
    ms: Date.now() - CLI_START,
    lockWaitMs: getLastLockWaitMs(),
    card: extra.card || extractCardRef(RAW_ARGV),
    ...(compactArgs.length ? { args: compactArgs } : {}),
    ...(error ? { error } : {}),
    ...(process.env.PLANNER_AGENT ? { meta: { agent: process.env.PLANNER_AGENT } } : {}),
  });
}

// A un intérprete en marcha se le recuerda el tiempo cuando le queda menos de una quinta parte.
function warnTime(S) {
  const c = process.env.PLANNER_CARD && S.cards.find((x) => x.id === process.env.PLANNER_CARD);
  if (!c?.lease?.limitAt) return;
  const left = Date.parse(c.lease.limitAt) - Date.now();
  const total = Date.parse(c.lease.limitAt) - Date.parse(c.lease.startedAt);
  if (!(total > 0) || left > total * 0.2) return;
  console.error(`⏳ Te quedan ${Math.max(0, Math.round(left / 60000))} min antes del corte. Marca lo hecho y, si no terminas, deja: nota ${c.id} "Relevo: <qué falta y por dónde seguir>" y termina.`);
}

// Un intérprete pide un archivo concreto fuera de su scope sin parar la tarjeta. Solo se concede si ninguna
// otra tarjeta en curso lo tiene; lo dudoso (carpetas, comodines, .env, el propio plan) sigue yendo a hold.
const MAX_EXTRA_SCOPE = 5;
const ROOT = path.resolve(__dirname, "..");
const repoOf = (rel) => {
  let d = path.join(ROOT, rel);
  while (d.startsWith(ROOT)) { if (fs.existsSync(path.join(d, ".git"))) return d; d = path.dirname(d); }
  return "";
};
// Con wait no concede nada: devuelve qué rutas espera y qué tarjetas las tienen (hold --espera).
function widenScope(S, c, raw, por, { wait = false } = {}) {
  if (c.col !== "curso" || !c.lease) die(`${c.id} no está en ejecución: cambia su scope con set ${c.id} scope "…"`);
  const lead = c.lease.tramo || c.id;
  if (process.env.PLANNER_CARD && process.env.PLANNER_CARD !== lead) die(`${c.id} no es tu tarjeta`);
  if (!(c.scope || []).length) die(`${c.id} no tiene scope: ya puede tocar cualquier archivo`);
  if (!por) die('falta el motivo: ampliar <id> <ruta> --por "motivo"');
  const mine = S.cards.filter((x) => x.col === "curso" && x.lease && (x.lease.tramo || x.id) === lead);
  const wt = path.join(WORKTREES_DIR, lead);
  const paths = raw.map((p) => {
    let rel = p;
    if (path.isAbsolute(p)) rel = path.relative(p.startsWith(wt + path.sep) ? wt : ROOT, p);
    if (rel.includes("*") || /[\\/]$/.test(p)) die(`"${p}": pide archivos concretos, no carpetas ni comodines`);
    rel = path.normalize(rel).split(path.sep).join("/");
    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) die(`"${p}" está fuera del proyecto`);
    const parts = rel.split("/");
    if (parts[0] === "plan" || parts.some((x) => x === ".git" || x === "node_modules" || x === "vendor" || /^\.env/.test(x))) die(`"${p}" no se puede pedir así: usa hold`);
    for (const base of [ROOT, wt]) if (fs.existsSync(path.join(base, rel)) && fs.statSync(path.join(base, rel)).isDirectory()) die(`"${p}" es una carpeta: pide archivos concretos`);
    return rel;
  }).filter((p) => !mine.some((x) => scopesOverlap([p], x.scope || [])));
  if (!paths.length) {
    if (wait) die("eso ya está en tu scope: sigue sin pausar");
    console.log(`✓ ${c.id}: ya estaba en tu scope`);
    return false;
  }
  const used = mine.reduce((n, x) => n + (x.lease.extra || 0), 0);
  if (used + paths.length > MAX_EXTRA_SCOPE) die(`ya pediste ${used} archivo${used === 1 ? "" : "s"} de más (máximo ${MAX_EXTRA_SCOPE}): el scope está mal planteado, usa hold`);
  const repos = new Set(mine.flatMap((x) => x.scope || []).map(repoOf));
  const owners = new Set();
  for (const p of paths) {
    if (!repos.has(repoOf(p))) die(`"${p}" está en un repo que no tienes en tu worktree: usa hold`);
    const other = S.cards.find((x) => x.col === "curso" && !mine.includes(x) && scopesOverlap([p], x.scope || []));
    if (other && !wait) die(`"${p}" lo tiene en curso ${other.id} (${other.title}): no lo toques. Avanza todo lo que no dependa de él; si es imprescindible, ejecuta hold ${c.id} "<qué te falta hacer ahí>" --espera ${p} y termina: la tarjeta sigue sola, con tu avance, cuando ${other.id} se integre`);
    if (other) owners.add(other.id);
  }
  if (wait) {
    if (!owners.size) die(`${paths.join(", ")} ya está libre: pídelo con ampliar ${c.id} ${paths.join(" ")} --por "motivo" y sigue`);
    return { paths, cards: [...owners] };
  }
  c.scope.push(...paths);
  c.lease.extra = (c.lease.extra || 0) + paths.length;
  c.notes = (c.notes ? c.notes + "\n" : "") + `Scope ampliado: ${paths.join(", ")} (${por})`;
  return paths;
}

const filesOf = (c) => c.files || [];
const filePath = (f) => path.join(FILES, f.file);
const orphans = (S) => {
  const used = new Set(S.cards.flatMap((c) => filesOf(c).map((f) => f.file)));
  try { return fs.readdirSync(FILES).filter((f) => !used.has(f) && !f.startsWith(".")); } catch { return []; }
};

const today = () => new Date().toISOString().slice(0, 10);
const SPEC_RE = /^[a-z0-9_-]+:[^\s,]+$/i;
const parseModels = (v) => {
  const list = String(v || "").split(",").map((x) => x.trim()).filter(Boolean);
  for (const m of list) if (!SPEC_RE.test(m)) die(`modelo "${m}" inválido: usa cli:modelo (mira node plan/cli.js runners)`);
  return list;
};
const die = (m) => { const e = new Error(m); e._cli = true; throw e; };
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const findIn = (arr, q) => arr.find((x) => x.id === q) || arr.find((x) => norm(x.name).startsWith(norm(q)));
const slug = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "plan";
const nextId = (p, arr) => p + (1 + arr.reduce((m, x) => { const n = x.id.startsWith(p) ? parseInt(x.id.slice(p.length), 10) || 0 : 0; return Math.max(m, n); }, 0));
const parseList = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);

function problems(S) {
  const out = [], ids = new Set(), dup = (id) => { if (ids.has(id)) out.push(`id duplicado: ${id}`); ids.add(id); };
  const cols = new Set(S.columns.map((c) => c.id)), phases = new Set(S.phases.map((p) => p.id)), areas = new Set(S.areas.map((a) => a.id));
  const cardIds = new Set(S.cards.map((c) => c.id));
  for (const c of S.cards) {
    dup(c.id);
    if (!c.title) out.push(`${c.id}: sin título`);
    if (!cols.has(c.col)) out.push(`${c.id}: columna "${c.col}" no existe`);
    if (c.phase && !phases.has(c.phase)) out.push(`${c.id}: fase "${c.phase}" no existe`);
    if (c.area && !areas.has(c.area)) out.push(`${c.id}: área "${c.area}" no existe`);
    if (!c.plan) out.push(`${c.id}: no tiene plan (toda tarjeta pertenece a un plan)`);
    else if (!S.plans.some((p) => p.id === c.plan)) out.push(`${c.id}: plan "${c.plan}" no existe`);
    if (!["alta", "media", "baja"].includes(c.priority)) out.push(`${c.id}: prioridad "${c.priority}" inválida`);
    if (c.tier && !TIERS.includes(c.tier)) out.push(`${c.id}: tier "${c.tier}" inválido (usa alto, medio o bajo)`);
    if (c.effort && !EFFORTS.includes(c.effort)) out.push(`${c.id}: effort "${c.effort}" inválido (usa bajo, medio, alto o max)`);
    if (c.minutes != null && !(Number.isInteger(c.minutes) && c.minutes >= 1 && c.minutes <= MAX_CARD_MIN)) out.push(`${c.id}: minutes debe ser un entero de 1 a ${MAX_CARD_MIN}`);
    if (c.models && (!Array.isArray(c.models) || c.models.some((m) => !SPEC_RE.test(m)))) out.push(`${c.id}: models debe ser una lista de cli:modelo`);
    if (c.depends && !Array.isArray(c.depends)) out.push(`${c.id}: depends debe ser una lista de ids`);
    else for (const dep of c.depends || []) {
      if (dep === c.id) out.push(`${c.id}: no puede depender de sí misma`);
      else if (!cardIds.has(dep)) out.push(`${c.id}: dependencia "${dep}" no existe`);
    }
    if (c.scope && !Array.isArray(c.scope)) out.push(`${c.id}: scope debe ser una lista de rutas`);
    if (c.col === "definir" && !/Falta decidir:/.test(c.notes || "")) out.push(`${c.id}: está en «Por definir» sin «Falta decidir: …» en las notas (si ya está decidido, va a «listo»)`);
    if (c.col !== "definir" && /Falta decidir:/.test(c.notes || "")) out.push(`${c.id}: dice «Falta decidir» pero está en «${c.col}» (¿muévela a definir o quita la línea?)`);
    for (const f of filesOf(c)) if (!f.file || !fs.existsSync(filePath(f))) out.push(`${c.id}: falta el adjunto ${f.file || "(sin nombre)"} en plan/data/files`);
  }
  for (const cyc of hasCycle(S.cards)) out.push(`ciclo en dependencias: ${cyc}`);
  for (const f of S.flows) { dup(f.id); for (const k of f.cards) if (!cardIds.has(k)) out.push(`${f.id}: tarjeta vinculada ${k} no existe`); if (!f.source?.trim()) out.push(`${f.id}: sin diagrama`); }
  for (const d of S.decisions) {
    dup(d.id);
    if (!d.text?.trim()) out.push(`${d.id}: decisión sin texto`);
    if (d.area && !areas.has(d.area)) out.push(`${d.id}: área "${d.area}" no existe`);
  }
  return out;
}

const col = (S, q) => findIn(S.columns, q) || die(`columna "${q}" no existe (${S.columns.map((c) => c.id).join(", ")})`);
const colName = (S, id) => (S.columns.find((c) => c.id === id) || {}).name || id;
const phaseName = (S, id) => (S.phases.find((p) => p.id === id) || {}).name || "Sin fase";
const areaName = (S, id) => (S.areas.find((a) => a.id === id) || {}).name || "General";
const planName = (S, id) => (S.plans.find((p) => p.id === id) || {}).name || "";
const flowsOf = (S, cid) => S.flows.filter((f) => f.cards.includes(cid)).map((f) => f.id);
const item = (S, id) => {
  const c = S.cards.find((x) => x.id === id); if (c) return ["card", c];
  const f = S.flows.find((x) => x.id === id); if (f) return ["flow", f];
  const d = S.decisions.find((x) => x.id === id); if (d) return ["dec", d];
  die(`"${id}" no existe`);
};
// Tiempo límite propio de una tarjeta (minutos por intérprete), para trabajo que tarda: deploys, migraciones, esperas.
const MAX_CARD_MIN = 240;
const parseMinutes = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CARD_MIN) die(`minutos "${v}" inválido (entero de 1 a ${MAX_CARD_MIN}, o "" para el automático)`);
  return n;
};
const cardLine = (S, c) => {
  const d = c.checklist.filter((x) => x.done).length, n = c.checklist.length;
  const bits = [
    c.plan ? "plan " + planName(S, c.plan) : "",
    areaName(S, c.area),
    phaseName(S, c.phase),
    c.tier ? "tier " + c.tier : "",
    c.effort ? "raz. " + c.effort : "",
    c.minutes ? `límite ${c.minutes} min` : "",
    (c.models || []).length ? "modelos " + c.models.join(",") : "",
    c.priority !== "media" ? c.priority : "",
    (c.depends || []).length ? "dep " + c.depends.join(",") : "",
    (c.scope || []).length ? "scope " + c.scope.join(",") : "",
    c.lease?.runner ? "en " + c.lease.runner : "",
    n ? `✓${d}/${n}` : "",
    filesOf(c).length ? `${filesOf(c).length} adjunto${filesOf(c).length > 1 ? "s" : ""}` : "",
    flowsOf(S, c.id).length ? "flujo " + flowsOf(S, c.id).join(",") : "",
  ].filter(Boolean);
  return `  - [${c.id}] ${c.title} (${bits.join(" · ")})`;
};

let [cmd = "resumen", ...args] = process.argv.slice(2);
if (cmd.startsWith("--")) { args.unshift(cmd); cmd = "resumen"; }
const flag = (name) => { const i = args.indexOf("--" + name); return i < 0 ? undefined : args.splice(i, 2)[1]; };

// Comandos que no modifican plan.json directamente (runners, board, swarm)
async function handleSwarmCommands() {
  if (cmd === "orquestacion" || cmd === "grupo" || cmd === "colmena") {
    const planId = flag("plan") || "";
    const maxArg = flag("max");
    const testCmd = flag("test") || "";
    const resumen = flag("resumen") || flag("brief") || flag("nota") || "";
    const [name, spec] = args;
    const role = "brain";
    const port = Number(process.env.PORT) || 5171;
    // Sin --max, el paralelo útil según las dependencias del plan (3 si no hay tarjetas listas todavía).
    const useful = maxArg == null ? require("./swarm").usefulParallel(readPlan().plan, { planFilter: planId }).proposed : 0;
    const maxParallel = maxArg != null && !Number.isNaN(Number(maxArg)) ? Math.max(1, Math.min(12, Math.round(Number(maxArg)))) : useful || 3;
    const config = { plan: planId, maxParallel, testCmd };
    const initialMessage = resumen || (maxArg != null || planId || testCmd
      ? `Grupo listo para orquestar con **${maxParallel} agente${maxParallel === 1 ? "" : "s"} en paralelo**${planId ? ` (plan \`${planId}\`)` : ""}${testCmd ? ` y prueba \`${testCmd}\`` : ""}.\n\n¿Confirmas que inicie la ejecución?`
      : "");
    const response = await fetch(`http://127.0.0.1:${port}/api/chats`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectDir: __dirname,
        role,
        name,
        config,
        ...(initialMessage ? { initialMessage } : {}),
        ...(spec ? runners.parseSpec(spec) : {}),
      }),
    });
    if (!response.ok) die(await response.text());
    const { agent } = await response.json();
    console.log(`Orquestación · ${agent.name} (${agent.cli}:${agent.model}) · grupo ${agent.hiveId} · paralelo ${agent.config?.maxParallel ?? maxParallel}`);
    return true;
  }
  if (cmd === "scan") {
    const quiet = args.includes("--quiet");
    const d = await runners.scan();
    const total = d.clis.reduce((n, c) => n + c.models.length, 0);
    if (quiet) {
      const names = d.clis.map((c) => `${c.id}(${c.models.length})`).join(", ") || "ninguno";
      console.log(`CLIs detectados: ${names} (${total} modelos)`);
    } else {
      console.log(runners.formatSummary(d, { raw: true }));
    }
    return true;
  }
  if (cmd === "rank") {
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    const altoArg = flag("alto-pct");
    const medioArg = flag("medio-pct");
    // Sin porcentajes: cortes naturales del pool. Con ellos: % del líder del ranking.
    const fixed = altoArg != null || medioArg != null;
    const altoPct = fixed ? (altoArg != null ? Number(altoArg) : runners.DEFAULT_ALTO_PCT) : null;
    const medioPct = fixed ? (medioArg != null ? Number(medioArg) : runners.DEFAULT_MEDIO_PCT) : null;
    if (fixed && (Number.isNaN(altoPct) || Number.isNaN(medioPct) || medioPct <= 0 || altoPct <= medioPct || altoPct > 100)) {
      die("--alto-pct y --medio-pct deben cumplir 0 < medio < alto <= 100");
    }
    const res = await runners.rankFromLeaderboard({ altoPct, medioPct, hiveId });
    console.log(`✓ Ranking Artificial Analysis aplicado${hiveId ? " en grupo " + hiveId : ""} (${res.matched} modelos clasificados, ${res.unmatched.length} sin puntaje omitidos · líder ${res.leader.name} ${res.leader.score})`);
    console.log(runners.formatSummary(res.data, { hiveId }));
    return true;
  }
  if (cmd === "runners") {
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    const raw = args.includes("--raw");
    let d = runners.readRunners();
    if (!d.scannedAt) d = await runners.scan();
    console.log(runners.formatSummary(d, { raw, hiveId }));
    return true;
  }
  if (cmd === "tier") {
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    const append = args.includes("--add");
    const clean = args.filter((a) => a !== "--add");
    const [nivel, ...specs] = clean;
    if (!nivel || !specs.length) die("uso: tier <alto|medio|bajo> [--add] [--grupo id] <cli:modelo>… (o clear)");
    const d = runners.setTier(nivel, specs, { append, hiveId });
    const tiers = runners.getTiersForGroup(d, hiveId);
    console.log(`✓ tier ${nivel}${hiveId ? " (" + hiveId + ")" : ""}: ${tiers[nivel].join(", ") || "(vacío)"}`);
    return true;
  }
  if (cmd === "classify") {
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    const file = flag("file");
    const rawJson = file ? fs.readFileSync(file, "utf8") : args.join(" ");
    if (!rawJson.trim()) die("uso: classify '{\"alto\":[...],\"medio\":[...],\"bajo\":[...]}' [--grupo id] o --file ruta.json");
    let obj;
    try { obj = JSON.parse(rawJson); } catch { die("JSON inválido en classify"); }
    const d = runners.setAllTiers(obj, { hiveId });
    const tiers = runners.getTiersForGroup(d, hiveId);
    const unc = runners.unclassifiedReport(d, { hiveId });
    console.log(`✓ clasificación guardada${hiveId ? " (" + hiveId + ")" : ""} · alto:${tiers.alto.length} · medio:${tiers.medio.length} · bajo:${tiers.bajo.length}`);
    if (unc.missingClis.length) console.log(`⚠ CLIs autenticados aún sin ningún modelo clasificado: ${unc.missingClis.join(", ")}`);
    return true;
  }
  if (cmd === "quota") {
    const minArg = flag("min");
    let d = runners.readRunners();
    if (!d.scannedAt) d = await runners.scan();
    if (minArg != null) {
      const n = Number(minArg);
      if (Number.isNaN(n) || n < 0 || n > 100) die("--min debe ser un porcentaje entre 0 y 100");
      d.minQuotaPct = n;
      runners.writeRunners(d);
    }
    d = await runners.refreshQuotas({ force: true });
    console.log(runners.formatSummary(d, { raw: args.includes("--raw") }));
    return true;
  }
  if (cmd === "cooldown") {
    const motivo = flag("motivo") || "manual";
    const [spec, minsArg] = args;
    if (!spec) die("uso: cooldown <cli:modelo> [minutos] [--motivo \"…\"]");
    const mins = minsArg && /^\d+$/.test(minsArg) ? +minsArg : 30;
    const r = runners.markCooldown(spec, { minutes: mins, reason: motivo });
    appendBoard({ kind: "quota", runner: r.spec, msg: `Cooldown ${r.minutes} min (${motivo})` });
    console.log(`✓ ${r.spec} en cooldown ${r.minutes} min (hasta ${r.cooldownUntil})`);
    return true;
  }
  if (cmd === "ready") {
    const [spec] = args;
    if (!spec) die("uso: ready <cli:modelo>");
    runners.markReady(spec);
    console.log(`✓ ${runners.parseSpec(spec).spec} listo`);
    return true;
  }
  if (cmd === "historial") {
    const { readHistory } = require("./history");
    const limit = +(flag("limit") || 20), q = String(flag("buscar") || "").toLowerCase();
    let list = readHistory({ limit: 0 });
    if (q) list = list.filter((e) => [e.summary, e.request, e.by, e.runner, ...e.files.map((f) => f.path)].join(" ").toLowerCase().includes(q));
    list = list.slice(0, limit);
    if (!list.length) { console.log(q ? "Ningún cambio coincide." : "Historial vacío: aún no hay cambios de archivos hechos desde General."); return true; }
    console.log(`# Historial (últimos ${list.length}, más reciente primero)`);
    for (const e of list) {
      const add = e.files.reduce((n, f) => n + (f.add || 0), 0), del = e.files.reduce((n, f) => n + (f.del || 0), 0);
      console.log(`- ${e.ts.slice(0, 16).replace("T", " ")} ${e.by ? e.by + " · " : ""}${e.runner || ""}${e.aborted ? " · detenido" : e.error ? " · con error" : ""}`);
      console.log(`  ${e.summary || e.request || "(sin resumen)"}`);
      if (e.summary && e.request) console.log(`  Pedido: ${e.request}`);
      console.log(`  ${e.files.length} archivo(s) +${add} -${del}: ${e.files.slice(0, 8).map((f) => f.st + " " + f.path).join(", ")}${e.files.length > 8 ? ", …" : ""}`);
    }
    return true;
  }
  if (cmd === "board") {
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    const limit = +(flag("limit") || 30);
    const cardId = flag("tarjeta") || "";
    const kind = flag("tipo") || "";
    const entries = readBoard({ limit, card: cardId, kind, hiveId });
    const holds = activeHolds(null, { hiveId });
    if (holds.length) {
      console.log("# Holds activos");
      holds.forEach((h) => console.log(`  - [${h.card || "GLOBAL"}] ${h.msg || "(sin motivo)"} (${h.ts.slice(0, 16).replace("T", " ")})`));
      console.log("");
    }
    if (!entries.length) { console.log("Tablero vacío."); return true; }
    console.log(`# Tablero${hiveId ? " (" + hiveId + ")" : ""} (últimos ${entries.length})`);
    for (const e of entries) {
      const who = [e.card, e.runner || e.agent].filter(Boolean).join(" · ");
      console.log(`  - ${e.ts.slice(11, 19)} [${e.kind}]${who ? ` (${who})` : ""} ${e.msg}`);
    }
    return true;
  }
  if (cmd === "post") {
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    const cardId = flag("tarjeta") || "";
    const agent = flag("agente") || "";
    const runner = flag("runner") || "";
    const [kind, msg] = args;
    if (!kind || !msg) die(`uso: post <${[...BOARD_KINDS].join("|")}> "mensaje" [--tarjeta cN] [--grupo id]`);
    if (!BOARD_KINDS.has(kind)) die(`tipo "${kind}" inválido (${[...BOARD_KINDS].join(", ")})`);
    const e = appendBoard({ kind, card: cardId, agent, runner, msg, hiveId });
    console.log(`✓ publicado [${e.kind}]${cardId ? " " + cardId : ""}: ${e.msg}`);
    return true;
  }
  if (cmd === "hold") {
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    const espera = parseList(flag("espera"));
    const hasCard = args.length >= 2 && /^c\d+$/i.test(args[0]);
    const cardId = hasCard ? args[0] : "";
    const msg = hasCard ? args.slice(1).join(" ") : args.join(" ");
    if (!msg.trim()) die('uso: hold [cN] "motivo" [--espera ruta1,ruta2] [--grupo id]');
    // Una pausa de un intérprete (lo lanza swarm con PLANNER_CARD) avisa al compositor en el momento.
    const byWorker = Boolean(process.env.PLANNER_CARD);
    const post = (extra = {}) => appendBoard({ kind: "hold", card: cardId, msg, hiveId, ...(byWorker ? { agent: "interprete", runner: process.env.PLANNER_AGENT || "" } : {}), ...extra });
    // Con --espera la pausa se levanta sola. Se mira y se anota con el lock puesto, para que la otra
    // tarjeta no se integre entre medias.
    const e = !espera.length ? post() : withLock(() => {
      const { plan: S } = readPlan();
      const c = S.cards.find((x) => x.id === cardId) || die('--espera necesita la tarjeta: hold cN "motivo" --espera ruta');
      const wait = widenScope(S, c, espera, msg, { wait: true });
      return post({ wait, msg: `${msg.trim()} · Espera ${wait.paths.join(", ")} (en curso en ${wait.cards.join(", ")}): se reanuda sola cuando se integre` });
    });
    console.log(`✓ HOLD activo [${cardId || "GLOBAL"}]: ${e.msg}`);
    return true;
  }
  if (cmd === "unhold") {
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    const cardId = args[0] && /^c\d+$/i.test(args[0]) ? args[0] : "";
    appendBoard({ kind: "unhold", card: cardId, msg: cardId ? `Hold liberado en ${cardId}` : "Holds liberados", hiveId });
    console.log(`✓ HOLD liberado [${cardId || "GLOBAL"}]`);
    return true;
  }
  if (cmd === "relevo") {
    // El compositor deja decidido quién lo releva si se queda sin cuota (se aplica sin esperar un turno).
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    // Se edita el archivo en crudo: readChats() daría por inactivo al compositor que está ejecutando este comando.
    const { CHATS_FILE } = require("./chat");
    let d;
    try { d = JSON.parse(fs.readFileSync(CHATS_FILE, "utf8")); } catch { die("no hay grupos de orquestación"); }
    const brains = (d.agents || []).filter((a) => a.role === "brain");
    const a = hiveId ? brains.find((x) => x.hiveId === hiveId) : brains.length === 1 ? brains[0] : null;
    if (!a) die(hiveId ? `grupo "${hiveId}" no existe` : "indica --grupo <id>");
    if (!args.length) {
      const cur = (a.config?.relay || []);
      console.log(cur.length ? `Relevo del compositor de «${a.name}»: ${cur.join(" → ")}` : `«${a.name}» no tiene relevo decidido (automático: mismo modelo por otro CLI, luego el mejor del nivel alto).`);
      return true;
    }
    const list = parseModels(args.join(","));
    const r = runners.readRunners();
    for (const m of list) {
      const { cli, model } = runners.parseSpec(m);
      const c = (r.clis || []).find((x) => x.id === cli);
      if (!c) die(`CLI "${cli}" no detectado (mira node plan/cli.js runners)`);
      if (!(c.models || []).some((x) => x === model || runners.baseModel(cli, x) === model)) die(`modelo "${model}" no existe en ${cli}`);
    }
    a.config = { ...(a.config || {}), relay: list };
    a.updatedAt = new Date().toISOString();
    const tmp = `${CHATS_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
    fs.renameSync(tmp, CHATS_FILE);
    console.log(list.length ? `✓ Relevo del compositor de «${a.name}»: ${list.join(" → ")}` : `✓ Relevo del compositor de «${a.name}»: automático`);
    return true;
  }
  if (cmd === "swarm") {
    // Por defecto la ejecución va en segundo plano y separada de quien la lanza: si el compositor
    // se cae (cuota, reinicio), los intérpretes siguen. --foreground la deja atada a esta terminal.
    const fg = args.includes("--foreground") || args.includes("--dry-run") || args.includes("--help") || args.includes("-h");
    if (fg) {
      const { runCli } = require("./swarm");
      await runCli(args.filter((a) => a !== "--foreground"));
      return true;
    }
    const { readSwarmState, LOGS_DIR } = require("./store");
    const { spawn } = require("child_process");
    if (readSwarmState().running) die("ya hay una ejecución activa en el proyecto (node plan/cli.js board para seguirla).");
    const gi = args.indexOf("--grupo");
    const hiveId = (gi >= 0 ? args[gi + 1] : "") || process.env.PLANNER_HIVE || "";
    if (hiveId && !/^[\w-]+$/.test(hiveId)) die("grupo inválido.");
    const swArgs = [path.join(__dirname, "swarm.js"), ...args, ...(gi < 0 && hiveId ? ["--grupo", hiveId] : [])];
    const outDir = path.join(LOGS_DIR, hiveId);
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, "swarm.out");
    const out = fs.openSync(outFile, "a");
    fs.writeSync(out, `\n=== ${new Date().toISOString()} · node plan/cli.js swarm ${args.join(" ")} ===\n`);
    const child = spawn(process.execPath, swArgs, { cwd: path.resolve(__dirname, ".."), detached: true, stdio: ["ignore", out, out] });
    child.unref();
    // Espera a que arranque de verdad o a que falle al validar (sin tarjetas, sin clasificar…).
    let exited = null;
    child.on("exit", (code) => { exited = code; });
    const t0 = Date.now();
    while (Date.now() - t0 < 15000 && exited === null && !readSwarmState().running) await new Promise((r) => setTimeout(r, 300));
    const rel = path.relative(process.cwd(), outFile);
    if (exited !== null && !readSwarmState().running) {
      const runLog = fs.readFileSync(outFile, "utf8");
      console.log(runLog.slice(runLog.lastIndexOf("\n=== ")).split("\n").slice(2, 27).join("\n").trim());
      if (exited === 0) { console.log("✓ Terminó enseguida: no había tarjetas listas para lanzar."); return true; }
      die(`la ejecución terminó al arrancar (código ${exited}). Registro: ${rel}`);
    }
    console.log(`✓ Orquestación en segundo plano${hiveId ? " (" + hiveId + ")" : ""} · pid ${child.pid}`);
    console.log(`  Sigue sola aunque esta sesión termine. Registro: ${rel} · muro: node plan/cli.js board${hiveId ? " --grupo " + hiveId : ""}`);
    console.log("  No esperes ni consultes en bucle: al terminar, el planner avisa al compositor del grupo en su chat.");
    return true;
  }
  if (cmd === "debug") {
    const hiveId = flag("grupo") || process.env.PLANNER_HIVE || "";
    if (args.includes("--limpiar") || args.includes("--clear")) {
      clearDebug({ hiveId });
      console.log(`✓ Log de debug limpiado${hiveId ? " (" + hiveId + ")" : ""} (plan/data/debug.jsonl)`);
      return true;
    }
    const fmtMs = (ms) => (ms >= 60000 ? (ms / 60000).toFixed(1) + "m" : ms >= 1000 ? (ms / 1000).toFixed(2) + "s" : ms + "ms");
    const limit = +(flag("limit") || 40);
    const cardId = flag("tarjeta") || "";
    const op = flag("op") || flag("cmd") || "";
    const src = flag("src") || "";
    const onlyErrors = args.includes("--errores") || args.includes("--errors");
    const showStats = args.includes("--stats") || (!onlyErrors && !cardId && !op && !src && !args.includes("--raw"));
    const all = readDebug({ limit: 0, card: cardId, op, src, hiveId, onlyErrors });
    if (!all.length) {
      console.log("Log de debug vacío (plan/data/debug.jsonl).");
      return true;
    }
    if (showStats) {
      const st = summarizeDebug(all);
      console.log(`# Debug y tiempos · ${st.totalEvents} eventos · ${st.totalErrors} errores · lock máx ${fmtMs(st.maxLockWaitMs)}${st.avgCliGapMs ? " · pausa media entre comandos " + fmtMs(st.avgCliGapMs) : ""}`);
      if (st.ops.length) {
        console.log("\n## Por operación (ordenado por tiempo total)");
        for (const o of st.ops.slice(0, 15)) {
          console.log(`  - ${o.key.padEnd(22)} ${String(o.count).padStart(4)}x · total ${fmtMs(o.totalMs).padStart(7)} · prom ${fmtMs(o.avgMs).padStart(6)} · p95 ${fmtMs(o.p95Ms).padStart(6)} · máx ${fmtMs(o.maxMs).padStart(6)}${o.errors ? ` · ${o.errors} err` : ""}`);
        }
      }
      if (st.cards.length) {
        console.log("\n## Por tarjeta");
        for (const c of st.cards.slice(0, 15)) {
          console.log(`  - [${c.card}] ${c.events} eventos · reloj ${fmtMs(c.wallMs)} · worker ${fmtMs(c.workerMs)} · merge ${fmtMs(c.mergeMs)}${c.errors ? ` · ${c.errors} err` : ""}`);
        }
      }
      if (st.runners.length) {
        console.log("\n## Por runner");
        for (const r of st.runners) {
          console.log(`  - ${r.runner}: ${r.runs} ejecuciones · prom ${fmtMs(r.avgMs)} · total ${fmtMs(r.totalMs)}${r.quotaErrors ? ` · ${r.quotaErrors} sin cuota` : ""}${r.errors ? ` · ${r.errors} err` : ""}`);
        }
      }
      if (st.recentErrors.length) {
        console.log("\n## Últimos errores");
        for (const e of st.recentErrors) {
          console.log(`  - ${e.ts.slice(11, 19)} [${e.src}:${e.op}]${e.card ? " " + e.card : ""} (${fmtMs(e.ms)}) ${e.error || "error"}`);
        }
      }
      if (args.includes("--stats")) return true;
      console.log("");
    }
    const tail = limit > 0 ? all.slice(-limit) : all;
    console.log(`# Eventos recientes (${tail.length}/${all.length})`);
    for (const e of tail) {
      const who = [e.card, e.runner].filter(Boolean).join(" · ");
      const lock = e.lockWaitMs ? ` lock:${e.lockWaitMs}ms` : "";
      const err = e.ok === false ? ` ✗ ${e.error || "error"}` : "";
      const argStr = e.args?.length ? ` [${e.args.join(" ")}]` : "";
      console.log(`  - ${e.ts.slice(11, 19)} ${e.ok === false ? "ERR" : "OK "} ${fmtMs(e.ms).padStart(7)}${lock} ${e.src}:${e.op}${who ? ` (${who})` : ""}${argStr}${err}`);
    }
    return true;
  }
  return false;
}

function writeAndWarn(S) {
  writePlanAtomic(S);
  const p = problems(S);
  if (p.length) console.error("⚠ El plan tiene problemas:\n  - " + p.join("\n  - "));
}

(async () => {
  if (await handleSwarmCommands()) { recordCli(true); return; }

  const isReadOnly = ["resumen", "ver", "validar"].includes(cmd);
  const run = isReadOnly ? (fn) => fn() : (fn) => withLock(fn);

  let createdCardId = "";
  run(() => {
    const loaded = readPlan();
    if (!loaded) die("falta plan/data/plan.json");
    const { plan: S, migrated } = loaded;
    if (migrated) {
      if (isReadOnly) withLock(() => writePlanAtomic(S));
      else writePlanAtomic(S);
      console.error("ℹ Plan actualizado al esquema nuevo.");
    }

    switch (cmd) {
      case "resumen": {
        const out = [`# Plan ${S.project || ""} · actualizado ${(S.updated || "").slice(0, 16).replace("T", " ")}`];
        if (S.guide?.length) { out.push("\n## Reglas del plan (obligatorias)"); S.guide.forEach((g) => out.push("- " + g)); }
        const onlyPlan = flag("plan"), pf = onlyPlan ? (findIn(S.plans, onlyPlan) || die(`plan "${onlyPlan}" no existe`)).id : null;
        if (!S.cards.length && !S.phases.length && !S.decisions.length)
          out.push("\n## Plan vacío\nSigue «Empezar desde cero» en plan/AGENTS.md.");
        if (S.plans.length) out.push("\n## Planes\n" + S.plans.map((p) => `- [${p.id}] ${p.name} (${S.cards.filter((c) => c.plan === p.id).length} tarjetas)`).join("\n"));
        out.push(pf ? `\n## Tablero del plan ${planName(S, pf)}` : "\n## Tablero");
        for (const c of S.columns) {
          const cs = S.cards.filter((x) => x.col === c.id && (!pf || x.plan === pf));
          out.push(`- ${c.name} [${c.id}] (${cs.length})`);
          cs.forEach((x) => out.push(cardLine(S, x) + (x.col === "definir" ? "\n      " + ((x.notes || "").match(/Falta decidir:[^\n]*/) || [""])[0] : "")));
        }
        out.push("\n## Roadmap");
        for (const p of S.phases) {
          const cs = S.cards.filter((x) => x.phase === p.id), last = S.columns[S.columns.length - 1]?.id;
          out.push(`- ${p.name} [${p.id}] ${cs.filter((x) => x.col === last).length}/${cs.length} hechas — ${p.goal || ""}`);
        }
        if (S.decisions.length) {
          out.push("\n## Decisiones (vigentes; no las contradigas sin preguntar)");
          S.decisions.forEach((d) => out.push(`- [${d.id}] ${d.text}${d.why ? " — " + d.why.split("\n")[0] : ""}${d.ref ? " (" + d.ref + ")" : ""}`));
        }
        if (S.flows.length) { out.push("\n## Flujos"); S.flows.forEach((f) => out.push(`- [${f.id}] ${f.title} — ${f.description || ""}${f.cards.length ? ` (tarjetas: ${f.cards.join(", ")})` : ""}`)); }
        const holds = activeHolds();
        if (holds.length) {
          out.push("\n## Holds activos");
          holds.forEach((h) => out.push(`- [${h.card || "GLOBAL"}] ${h.msg}`));
        }
        out.push(`\nÁreas: ${S.areas.map((a) => a.id).join(", ")} · Columnas: ${S.columns.map((c) => c.id).join(", ")} · Fases: ${S.phases.map((p) => p.id).join(", ")}`);
        console.log(out.join("\n"));
        break;
      }
      case "ver": {
        const [kind, x] = item(S, args[0] || die("falta id"));
        const extra = kind === "card" ? {
          _estado: colName(S, x.col), _fase: phaseName(S, x.phase), _flujos: flowsOf(S, x.id),
          ...(filesOf(x).length ? { _adjuntos: filesOf(x).map((f) => filePath(f)) } : {}),
        } : {};
        console.log(JSON.stringify({ ...x, ...extra }, null, 2));
        break;
      }
      case "mover": {
        const [kind, c] = item(S, args[0] || die("falta id")); if (kind !== "card") die("solo tarjetas");
        const dest = col(S, args[1] || die("falta columna")).id;
        if (dest === "definir" && !/Falta decidir:/.test(c.notes || "")) die(`Antes añade qué falta: nota ${c.id} "Falta decidir: …"`);
        if (c.col === "definir" && dest !== "definir") c.notes = (c.notes || "").replace(/^Falta decidir:[^\n]*\n?/m, "").trim();
        c.col = dest;
        if (dest !== "curso" && c.lease) delete c.lease;
        writeAndWarn(S); console.log(`✓ ${c.id} → ${colName(S, c.col)}`);
        break;
      }
      case "check": {
        const [kind, c] = item(S, args[0] || die("falta id")); if (kind !== "card") die("solo tarjetas");
        const q = args[1] ?? die("falta paso (número desde 1 o texto)");
        const step = /^\d+$/.test(q) ? c.checklist[+q - 1] : c.checklist.find((x) => norm(x.t).includes(norm(q)));
        if (!step) die(`paso "${q}" no encontrado`);
        step.done = args[2] !== "off"; writeAndWarn(S); console.log(`✓ ${c.id}: ${step.done ? "[x]" : "[ ]"} ${step.t}`);
        break;
      }
      case "paso": {
        const [kind, c] = item(S, args[0] || die("falta id")); if (kind !== "card") die("solo tarjetas");
        c.checklist.push({ t: args[1] || die("falta texto"), done: false }); writeAndWarn(S); console.log(`✓ ${c.id}: paso añadido`);
        break;
      }
      case "nota": {
        const [kind, x] = item(S, args[0] || die("falta id")); const t = args[1] || die("falta texto");
        const k = kind === "dec" ? "why" : kind === "flow" ? "description" : "notes";
        x[k] = x[k] ? x[k] + "\n" + t : t; if (kind === "flow") x.updated = today();
        writeAndWarn(S); console.log(`✓ ${x.id}: nota añadida`);
        break;
      }
      case "nueva": {
        const c0 = flag("col"), a = flag("area"), fa = flag("fase"), pr = flag("prio"), no = flag("nota"), fl = flag("flujo"), pl = flag("plan");
        const ti = flag("tier"), ef = flag("effort"), dp = flag("deps"), sc = flag("scope"), mo = flag("modelos"), mi = flag("minutos");
        const minutes = mi ? parseMinutes(mi) : 0;
        const title = args[0] || die('falta título: nueva "título" --col <columna>');
        if (!c0) die("--col es obligatorio. «listo» = ya decidido · «definir» = espera decisión del usuario (con --nota \"Falta decidir: …\") · «ideas» = sin compromiso.");
        if (col(S, c0).id === "definir" && !/^Falta decidir:/.test(no || "")) die('En «definir» la nota debe empezar por «Falta decidir: …». Si ya está decidido, usa --col listo.');
        if (a && !S.areas.find((x) => x.id === a)) die(`área "${a}" no existe`);
        if (ti && !TIERS.includes(ti)) die(`tier "${ti}" inválido (usa: alto, medio, bajo)`);
        const effNorm = ef ? normEffort(ef) : "";
        if (ef && !effNorm) die(`effort "${ef}" inválido (usa: bajo, medio, alto, max)`);
        const deps = dp ? parseList(dp) : [];
        for (const d of deps) if (!S.cards.some((x) => x.id === d)) die(`dependencia "${d}" no existe`);
        const scope = sc ? parseList(sc) : [];
        const c = {
          id: nextId("c", S.cards),
          col: c0 ? col(S, c0).id : S.columns[0].id,
          phase: fa ? (findIn(S.phases, fa) || die(`fase "${fa}" no existe`)).id : "",
          plan: pl ? (findIn(S.plans, pl) || die(`plan "${pl}" no existe (${S.plans.map((p) => p.id).join(", ")})`)).id
            : S.plans.length === 1 ? S.plans[0].id : die(`hay varios planes: indica --plan <${S.plans.map((p) => p.id).join("|")}>`),
          area: a || S.areas[0]?.id || "",
          priority: pr || "media",
          title,
          notes: no || "",
          checklist: [],
          ...(ti ? { tier: ti } : {}),
          ...(effNorm ? { effort: effNorm } : {}),
          ...(minutes ? { minutes } : {}),
          ...(mo && parseModels(mo).length ? { models: parseModels(mo) } : {}),
          ...(deps.length ? { depends: deps } : {}),
          ...(scope.length ? { scope } : {}),
        };
        S.cards.push(c);
        createdCardId = c.id;
        if (fl) (S.flows.find((f) => f.id === fl) || die(`flujo "${fl}" no existe`)).cards.push(c.id);
        writeAndWarn(S); console.log(`✓ creada [${c.id}] ${title} → ${colName(S, c.col)} · ${phaseName(S, c.phase)}`);
        break;
      }
      case "plan": {
        const name = args[0] || die('falta el nombre: plan "Pasarela de pagos"');
        if (S.plans.some((p) => norm(p.name) === norm(name))) die(`ya existe un plan "${name}"`);
        let id = slug(name), k = 2; while (S.plans.some((p) => p.id === id)) id = slug(name) + "-" + k++;
        S.plans.push({ id, name }); writeAndWarn(S); console.log(`✓ plan [${id}] ${name}`);
        break;
      }
      case "decidir": {
        const por = flag("por"), a = flag("area"), ref = flag("ref"), tc = flag("tarjeta");
        const text = args[0] || die('falta la decisión: decidir "texto" [--por "motivo"]');
        if (a && !S.areas.find((x) => x.id === a)) die(`área "${a}" no existe`);
        let c = null;
        if (tc) { const [kind, x] = item(S, tc); if (kind !== "card") die("--tarjeta debe ser una tarjeta"); c = x; }
        const d = { id: nextId("d", S.decisions), text, why: por || "", area: a || c?.area || "", ref: ref || "", date: today() };
        S.decisions.push(d);
        if (c) {
          if (c.col === "definir") { c.notes = (c.notes || "").replace(/^Falta decidir:[^\n]*\n?/m, "").trim(); c.col = "listo"; }
          c.notes = (c.notes ? c.notes + "\n" : "") + `Decidido (${d.id}): ${text}`;
        }
        writeAndWarn(S); console.log(`✓ decisión [${d.id}] ${text}${c ? ` · ${c.id} → ${colName(S, c.col)}` : ""}`);
        break;
      }
      case "adjuntar": {
        const [kind, c] = item(S, args[0] || die('falta id: adjuntar <id> "ruta" ["ruta"…]')); if (kind !== "card") die("solo tarjetas");
        const paths = args.slice(1); if (!paths.length) die("falta la ruta del archivo");
        fs.mkdirSync(FILES, { recursive: true }); c.files ||= [];
        for (const src of paths) {
          const ext = path.extname(src).slice(1).toLowerCase();
          if (!FILE_TYPES[ext]) die(`${src}: solo imágenes (png, jpg, gif, webp, avif) o PDF`);
          if (!fs.existsSync(src)) die(`${src}: no existe`);
          if (fs.statSync(src).size > MAX_FILE) die(`${src}: pesa más de 20 MB`);
          const file = fileName(src, ext);
          fs.copyFileSync(src, path.join(FILES, file));
          c.files.push({ file, name: path.basename(src), added: today() });
          console.log(`✓ ${c.id}: adjuntado ${path.basename(src)} → plan/data/files/${file}`);
        }
        writeAndWarn(S);
        break;
      }
      case "set": {
        const [kind, x] = item(S, args[0] || die("falta id")); const k = args[1] || die("falta campo"), v = args[2] ?? die("falta valor");
        if (kind === "card" && k === "tier") {
          if (v && !TIERS.includes(v)) die(`tier "${v}" inválido (usa: alto, medio, bajo o "")`);
          if (v) x.tier = v; else delete x.tier;
          writeAndWarn(S); console.log(`✓ ${x.id}.tier = ${x.tier || "(vacío)"}`);
          break;
        }
        if (kind === "card" && k === "effort") {
          const eff = v ? normEffort(v) : "";
          if (v && !eff) die(`effort "${v}" inválido (usa: bajo, medio, alto, max o "")`);
          if (eff) x.effort = eff; else delete x.effort;
          writeAndWarn(S); console.log(`✓ ${x.id}.effort = ${x.effort || "(automático)"}`);
          break;
        }
        if (kind === "card" && (k === "minutos" || k === "minutes")) {
          const n = v ? parseMinutes(v) : 0;
          if (n) x.minutes = n; else delete x.minutes;
          writeAndWarn(S); console.log(`✓ ${x.id}.minutos = ${n || "(automático según nivel y razonamiento)"}`);
          break;
        }
        if (kind === "card" && (k === "modelos" || k === "models")) {
          const list = parseModels(v);
          if (list.length) x.models = list; else delete x.models;
          writeAndWarn(S); console.log(`✓ ${x.id}.modelos = ${list.length ? list.join(", ") : "(automático según nivel)"}`);
          break;
        }
        if (kind === "card" && (k === "depends" || k === "deps")) {
          const list = parseList(v);
          for (const d of list) if (!S.cards.some((c) => c.id === d)) die(`dependencia "${d}" no existe`);
          if (list.length) x.depends = list; else delete x.depends;
          writeAndWarn(S); console.log(`✓ ${x.id}.depends = ${(x.depends || []).join(", ") || "(vacío)"}`);
          break;
        }
        if (kind === "card" && k === "scope") {
          const list = parseList(v);
          if (list.length) x.scope = list; else delete x.scope;
          writeAndWarn(S); console.log(`✓ ${x.id}.scope = ${(x.scope || []).join(", ") || "(vacío)"}`);
          break;
        }
        if (["id", "cards", "checklist", "lease"].includes(k) || (x[k] !== undefined && typeof x[k] === "object")) die(`"${k}" no se cambia con set`);
        x[k] = k === "col" ? col(S, v).id : k === "phase" && v ? (findIn(S.phases, v) || die(`fase "${v}" no existe`)).id
          : k === "plan" ? (findIn(S.plans, v || die("toda tarjeta pertenece a un plan")) || die(`plan "${v}" no existe`)).id : v;
        writeAndWarn(S); console.log(`✓ ${x.id}.${k} = ${x[k]}`);
        break;
      }
      case "ampliar": {
        const por = flag("por") || "";
        const [kind, c] = item(S, args[0] || die('falta id: ampliar <id> <ruta> […] --por "motivo"')); if (kind !== "card") die("solo tarjetas");
        if (args.length < 2) die("falta la ruta del archivo");
        const got = widenScope(S, c, args.slice(1), por);
        if (got) {
          writeAndWarn(S);
          appendBoard({ kind: "info", card: c.id, runner: process.env.PLANNER_AGENT || "", msg: `Scope ampliado: ${got.join(", ")} (${por})` });
          console.log(`✓ ${c.id}: ${got.join(", ")} ya es de tu scope`);
        }
        break;
      }
      case "limpiar": {
        const o = orphans(S); o.forEach((f) => fs.rmSync(path.join(FILES, f)));
        console.log(o.length ? `✓ borrados ${o.length} archivos sin tarjeta` : "✓ no hay archivos sin tarjeta");
        break;
      }
      case "validar": {
        const p = problems(S), o = orphans(S);
        if (o.length) console.log(`ℹ ${o.length} archivo${o.length > 1 ? "s" : ""} en plan/data/files sin tarjeta (node plan/cli.js limpiar para borrarlos)`);
        if (!p.length) { console.log(`✓ Plan válido (${S.cards.length} tarjetas, ${S.flows.length} flujos, ${S.decisions.length} decisiones)`); break; }
        console.error("✗ Problemas:\n  - " + p.join("\n  - ")); process.exit(1);
      }
      default:
        die(`comando "${cmd}" desconocido. Usa: resumen, ver, mover, check, paso, nota, nueva, plan, decidir, adjuntar, ampliar, limpiar, set, validar, scan, rank, runners, tier, classify, quota, cooldown, ready, board, historial, post, hold, unhold, orquestacion, relevo, swarm, debug`);
    }
    warnTime(S);
  });
  recordCli(true, "", createdCardId ? { card: createdCardId } : {});
})().catch((e) => {
  recordCli(false, e.message || String(e));
  console.error("✗ " + (e.message || e));
  process.exit(1);
});
