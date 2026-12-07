#!/usr/bin/env node
// CLI del plan para agentes de IA. Lee/escribe plan/data/plan.json de forma atómica.
// La página abierta se actualiza sola (el servidor avisa del cambio).
//
//   node plan/cli.js [--plan <id>]       resumen compacto de todo el plan (con --plan, el tablero de ese plan)
//   node plan/cli.js plan "Nombre"       crea un plan (frente de trabajo: un servicio, una funcionalidad…)
//   node plan/cli.js ver <id>            detalle de una tarjeta / flujo / decisión (c7, fl1, d1)
//   node plan/cli.js mover <id> <col>    mueve una tarjeta de columna (id o nombre: curso, hecho…)
//   node plan/cli.js check <id> <n|texto> [off]   marca (o desmarca) un paso del checklist
//   node plan/cli.js paso <id> "texto"   añade un paso al checklist
//   node plan/cli.js nota <id> "texto"   añade una línea a las notas (tarjeta, flujo o decisión)
//   node plan/cli.js nueva "título" --col <listo|definir|ideas…> [--area back] [--fase f1] [--prio alta] [--nota "…"] [--flujo fl1] [--plan pagos]
//        --col es obligatorio. «definir» SOLO si espera una decisión del usuario, y entonces --nota debe
//        empezar por «Falta decidir: …». Lo ya decidido va a «listo».
//   node plan/cli.js decidir "decisión" [--por "motivo"] [--area id] [--ref enlace|ruta] [--tarjeta c7]
//        registra una decisión del usuario. Con --tarjeta, esa tarjeta sale de «Por definir» a «Listo».
//   node plan/cli.js adjuntar <id> "ruta" ["ruta"…]   adjunta capturas o PDF a una tarjeta (se copian a plan/data/files)
//   node plan/cli.js limpiar             borra los adjuntos que ya no usa ninguna tarjeta
//   node plan/cli.js validar             comprueba el plan (referencias, columnas, «Falta decidir»…)
//   node plan/cli.js set <id> <campo> "valor"   cambia un campo simple (title, area, phase, priority, status…)
//
// Para cambios grandes (flujos Mermaid, varios elementos) edita el JSON directamente con node,
// manteniendo el esquema descrito en plan/AGENTS.md.
const fs = require("fs");
const path = require("path");
const { migrate } = require("./migrate");
const { FILES, FILE_TYPES, MAX_FILE, fileName } = require("./files");

const FILE = path.join(__dirname, "data", "plan.json");
const S = JSON.parse(fs.readFileSync(FILE, "utf8"));
const migrated = migrate(S);
S.cards ||= []; S.flows ||= []; S.phases ||= []; S.areas ||= []; S.columns ||= [];
S.flows.forEach((f) => (f.cards ||= []));
const filesOf = (c) => c.files || [];
const filePath = (f) => path.join(FILES, f.file);
// Archivos en data/files que ya no usa ninguna tarjeta (p. ej. de una tarjeta borrada)
const orphans = () => {
  const used = new Set(S.cards.flatMap((c) => filesOf(c).map((f) => f.file)));
  try { return fs.readdirSync(FILES).filter((f) => !used.has(f) && !f.startsWith(".")); } catch { return []; }
};

const today = () => new Date().toISOString().slice(0, 10);
const die = (m) => { console.error("✗ " + m); process.exit(1); };
function problems() {
  const out = [], ids = new Set(), dup = (id) => { if (ids.has(id)) out.push(`id duplicado: ${id}`); ids.add(id); };
  const cols = new Set(S.columns.map((c) => c.id)), phases = new Set(S.phases.map((p) => p.id)), areas = new Set(S.areas.map((a) => a.id));
  for (const c of S.cards) {
    dup(c.id);
    if (!c.title) out.push(`${c.id}: sin título`);
    if (!cols.has(c.col)) out.push(`${c.id}: columna "${c.col}" no existe`);
    if (c.phase && !phases.has(c.phase)) out.push(`${c.id}: fase "${c.phase}" no existe`);
    if (c.area && !areas.has(c.area)) out.push(`${c.id}: área "${c.area}" no existe`);
    if (!c.plan) out.push(`${c.id}: no tiene plan (toda tarjeta pertenece a un plan)`);
    else if (!S.plans.some((p) => p.id === c.plan)) out.push(`${c.id}: plan "${c.plan}" no existe`);
    if (!["alta", "media", "baja"].includes(c.priority)) out.push(`${c.id}: prioridad "${c.priority}" inválida`);
    if (c.col === "definir" && !/Falta decidir:/.test(c.notes || "")) out.push(`${c.id}: está en «Por definir» sin «Falta decidir: …» en las notas (si ya está decidido, va a «listo»)`);
    if (c.col !== "definir" && /Falta decidir:/.test(c.notes || "")) out.push(`${c.id}: dice «Falta decidir» pero está en «${c.col}» (¿muévela a definir o quita la línea?)`);
    for (const f of filesOf(c)) if (!f.file || !fs.existsSync(filePath(f))) out.push(`${c.id}: falta el adjunto ${f.file || "(sin nombre)"} en plan/data/files`);
  }
  for (const f of S.flows) { dup(f.id); for (const k of f.cards) if (!S.cards.find((c) => c.id === k)) out.push(`${f.id}: tarjeta vinculada ${k} no existe`); if (!f.source?.trim()) out.push(`${f.id}: sin diagrama`); }
  for (const d of S.decisions) {
    dup(d.id);
    if (!d.text?.trim()) out.push(`${d.id}: decisión sin texto`);
    if (d.area && !areas.has(d.area)) out.push(`${d.id}: área "${d.area}" no existe`);
  }
  return out;
}
const write = () => {
  S.updated = new Date().toISOString();
  fs.writeFileSync(FILE + ".tmp", JSON.stringify(S, null, 2));
  fs.renameSync(FILE + ".tmp", FILE);
  const p = problems(); if (p.length) console.error("⚠ El plan tiene problemas:\n  - " + p.join("\n  - "));
};
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const findIn = (arr, q) => arr.find((x) => x.id === q) || arr.find((x) => norm(x.name).startsWith(norm(q)));
const col = (q) => findIn(S.columns, q) || die(`columna "${q}" no existe (${S.columns.map((c) => c.id).join(", ")})`);
const colName = (id) => (S.columns.find((c) => c.id === id) || {}).name || id;
const phaseName = (id) => (S.phases.find((p) => p.id === id) || {}).name || "Sin fase";
const areaName = (id) => (S.areas.find((a) => a.id === id) || {}).name || "General";
const planName = (id) => (S.plans.find((p) => p.id === id) || {}).name || "";
const slug = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "plan";
const flowsOf = (cid) => S.flows.filter((f) => f.cards.includes(cid)).map((f) => f.id);
const nextId = (p, arr) => p + (1 + arr.reduce((m, x) => { const n = x.id.startsWith(p) ? parseInt(x.id.slice(p.length), 10) || 0 : 0; return Math.max(m, n); }, 0));
const item = (id) => {
  const c = S.cards.find((x) => x.id === id); if (c) return ["card", c];
  const f = S.flows.find((x) => x.id === id); if (f) return ["flow", f];
  const d = S.decisions.find((x) => x.id === id); if (d) return ["dec", d];
  die(`"${id}" no existe`);
};
const cardLine = (c) => {
  const d = c.checklist.filter((x) => x.done).length, n = c.checklist.length;
  const bits = [c.plan ? "plan " + planName(c.plan) : "", areaName(c.area), phaseName(c.phase), c.priority !== "media" ? c.priority : "", n ? `✓${d}/${n}` : "", filesOf(c).length ? `${filesOf(c).length} adjunto${filesOf(c).length > 1 ? "s" : ""}` : "", flowsOf(c.id).length ? "flujo " + flowsOf(c.id).join(",") : ""].filter(Boolean);
  return `  - [${c.id}] ${c.title} (${bits.join(" · ")})`;
};
const flag = (name) => { const i = args.indexOf("--" + name); return i < 0 ? undefined : args.splice(i, 2)[1]; };

let [cmd = "resumen", ...args] = process.argv.slice(2);
if (cmd.startsWith("--")) { args.unshift(cmd); cmd = "resumen"; } // node plan/cli.js --plan pagos
if (migrated) { write(); console.error("ℹ Plan actualizado al esquema nuevo."); }

switch (cmd) {
  case "resumen": {
    const out = [`# Plan ${S.project || ""} · actualizado ${(S.updated || "").slice(0, 16).replace("T", " ")}`];
    if (S.guide?.length) { out.push("\n## Reglas del plan (obligatorias)"); S.guide.forEach((g) => out.push("- " + g)); }
    // --plan <id>: el tablero solo de ese plan (roadmap, decisiones y flujos siguen siendo globales)
    const onlyPlan = flag("plan"), pf = onlyPlan ? (findIn(S.plans, onlyPlan) || die(`plan "${onlyPlan}" no existe`)).id : null;
    if (!S.cards.length && !S.phases.length && !S.decisions.length)
      out.push("\n## Plan vacío\nSigue «Empezar desde cero» en plan/AGENTS.md.");
    if (S.plans.length) out.push("\n## Planes\n" + S.plans.map((p) => `- [${p.id}] ${p.name} (${S.cards.filter((c) => c.plan === p.id).length} tarjetas)`).join("\n"));
    out.push(pf ? `\n## Tablero del plan ${planName(pf)}` : "\n## Tablero");
    for (const c of S.columns) {
      const cs = S.cards.filter((x) => x.col === c.id && (!pf || x.plan === pf));
      out.push(`- ${c.name} [${c.id}] (${cs.length})`); cs.forEach((x) => out.push(cardLine(x) + (x.col === "definir" ? "\n      " + ((x.notes || "").match(/Falta decidir:[^\n]*/) || [""])[0] : "")));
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
    out.push(`\nÁreas: ${S.areas.map((a) => a.id).join(", ")} · Columnas: ${S.columns.map((c) => c.id).join(", ")} · Fases: ${S.phases.map((p) => p.id).join(", ")}`);
    console.log(out.join("\n"));
    break;
  }
  case "ver": {
    const [kind, x] = item(args[0] || die("falta id"));
    const extra = kind === "card" ? { _estado: colName(x.col), _fase: phaseName(x.phase), _flujos: flowsOf(x.id),
      ...(filesOf(x).length ? { _adjuntos: filesOf(x).map((f) => filePath(f)) } : {}) } : {};
    console.log(JSON.stringify({ ...x, ...extra }, null, 2));
    break;
  }
  case "mover": {
    const [kind, c] = item(args[0] || die("falta id")); if (kind !== "card") die("solo tarjetas");
    const dest = col(args[1] || die("falta columna")).id;
    if (dest === "definir" && !/Falta decidir:/.test(c.notes || "")) die(`Antes añade qué falta: nota ${c.id} "Falta decidir: …"`);
    if (c.col === "definir" && dest !== "definir") c.notes = (c.notes || "").replace(/^Falta decidir:[^\n]*\n?/m, "").trim();
    c.col = dest; write(); console.log(`✓ ${c.id} → ${colName(c.col)}`);
    break;
  }
  case "check": {
    const [kind, c] = item(args[0] || die("falta id")); if (kind !== "card") die("solo tarjetas");
    const q = args[1] ?? die("falta paso (número desde 1 o texto)");
    const step = /^\d+$/.test(q) ? c.checklist[+q - 1] : c.checklist.find((x) => norm(x.t).includes(norm(q)));
    if (!step) die(`paso "${q}" no encontrado`);
    step.done = args[2] !== "off"; write(); console.log(`✓ ${c.id}: ${step.done ? "[x]" : "[ ]"} ${step.t}`);
    break;
  }
  case "paso": {
    const [kind, c] = item(args[0] || die("falta id")); if (kind !== "card") die("solo tarjetas");
    c.checklist.push({ t: args[1] || die("falta texto"), done: false }); write(); console.log(`✓ ${c.id}: paso añadido`);
    break;
  }
  case "nota": {
    const [kind, x] = item(args[0] || die("falta id")); const t = args[1] || die("falta texto");
    const k = kind === "dec" ? "why" : kind === "flow" ? "description" : "notes";
    x[k] = x[k] ? x[k] + "\n" + t : t; if (kind === "flow") x.updated = today();
    write(); console.log(`✓ ${x.id}: nota añadida`);
    break;
  }
  case "nueva": {
    const c0 = flag("col"), a = flag("area"), fa = flag("fase"), pr = flag("prio"), no = flag("nota"), fl = flag("flujo"), pl = flag("plan");
    const title = args[0] || die('falta título: nueva "título" --col <columna>');
    if (!c0) die("--col es obligatorio. «listo» = ya decidido · «definir» = espera decisión del usuario (con --nota \"Falta decidir: …\") · «ideas» = sin compromiso.");
    if (col(c0).id === "definir" && !/^Falta decidir:/.test(no || "")) die('En «definir» la nota debe empezar por «Falta decidir: …». Si ya está decidido, usa --col listo.');
    if (a && !S.areas.find((x) => x.id === a)) die(`área "${a}" no existe`);
    const c = { id: nextId("c", S.cards), col: c0 ? col(c0).id : S.columns[0].id, phase: fa ? (findIn(S.phases, fa) || die(`fase "${fa}" no existe`)).id : "",
      // Con un solo plan va a ese; con varios hay que decir a cuál
      plan: pl ? (findIn(S.plans, pl) || die(`plan "${pl}" no existe (${S.plans.map((p) => p.id).join(", ")})`)).id
        : S.plans.length === 1 ? S.plans[0].id : die(`hay varios planes: indica --plan <${S.plans.map((p) => p.id).join("|")}>`),
      area: a || S.areas[0]?.id || "", priority: pr || "media", title, notes: no || "", checklist: [] };
    S.cards.push(c);
    if (fl) (S.flows.find((f) => f.id === fl) || die(`flujo "${fl}" no existe`)).cards.push(c.id);
    write(); console.log(`✓ creada [${c.id}] ${title} → ${colName(c.col)} · ${phaseName(c.phase)}`);
    break;
  }
  case "plan": {
    const name = args[0] || die('falta el nombre: plan "Pasarela de pagos"');
    if (S.plans.some((p) => norm(p.name) === norm(name))) die(`ya existe un plan "${name}"`);
    let id = slug(name), k = 2; while (S.plans.some((p) => p.id === id)) id = slug(name) + "-" + k++;
    S.plans.push({ id, name }); write(); console.log(`✓ plan [${id}] ${name}`);
    break;
  }
  case "decidir": {
    const por = flag("por"), a = flag("area"), ref = flag("ref"), tc = flag("tarjeta");
    const text = args[0] || die('falta la decisión: decidir "texto" [--por "motivo"]');
    if (a && !S.areas.find((x) => x.id === a)) die(`área "${a}" no existe`);
    let c = null;
    if (tc) { const [kind, x] = item(tc); if (kind !== "card") die("--tarjeta debe ser una tarjeta"); c = x; }
    const d = { id: nextId("d", S.decisions), text, why: por || "", area: a || c?.area || "", ref: ref || "", date: today() };
    S.decisions.push(d);
    if (c) {
      if (c.col === "definir") { c.notes = (c.notes || "").replace(/^Falta decidir:[^\n]*\n?/m, "").trim(); c.col = "listo"; }
      c.notes = (c.notes ? c.notes + "\n" : "") + `Decidido (${d.id}): ${text}`;
    }
    write(); console.log(`✓ decisión [${d.id}] ${text}${c ? ` · ${c.id} → ${colName(c.col)}` : ""}`);
    break;
  }
  case "adjuntar": {
    const [kind, c] = item(args[0] || die('falta id: adjuntar <id> "ruta" ["ruta"…]')); if (kind !== "card") die("solo tarjetas");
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
    write();
    break;
  }
  case "set": {
    const [, x] = item(args[0] || die("falta id")); const k = args[1] || die("falta campo"), v = args[2] ?? die("falta valor");
    if (["id", "cards", "checklist"].includes(k) || (x[k] !== undefined && typeof x[k] === "object")) die(`"${k}" no se cambia con set`);
    x[k] = k === "col" ? col(v).id : k === "phase" && v ? (findIn(S.phases, v) || die(`fase "${v}" no existe`)).id
      : k === "plan" ? (findIn(S.plans, v || die("toda tarjeta pertenece a un plan")) || die(`plan "${v}" no existe`)).id : v;
    write(); console.log(`✓ ${x.id}.${k} = ${x[k]}`);
    break;
  }
  case "limpiar": {
    const o = orphans(); o.forEach((f) => fs.rmSync(path.join(FILES, f)));
    console.log(o.length ? `✓ borrados ${o.length} archivos sin tarjeta` : "✓ no hay archivos sin tarjeta");
    break;
  }
  case "validar": {
    const p = problems(), o = orphans();
    if (o.length) console.log(`ℹ ${o.length} archivo${o.length > 1 ? "s" : ""} en plan/data/files sin tarjeta (node plan/cli.js limpiar para borrarlos)`);
    if (!p.length) { console.log(`✓ Plan válido (${S.cards.length} tarjetas, ${S.flows.length} flujos, ${S.decisions.length} decisiones)`); break; }
    console.error("✗ Problemas:\n  - " + p.join("\n  - ")); process.exit(1);
  }
  default:
    die(`comando "${cmd}" desconocido. Usa: resumen, ver, mover, check, paso, nota, nueva, plan, decidir, adjuntar, limpiar, set, validar`);
}
