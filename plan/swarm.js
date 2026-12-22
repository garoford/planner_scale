#!/usr/bin/env node
// Motor de colmena para planner_scale: ejecuta tarjetas en paralelo en git worktrees aislados,
// respeta dependencias, single-owner por scope, holds, circuit breaker de cuotas y merge single-writer.
// Sin dependencias externas: solo Node estándar + git.
const fs = require("fs");
const path = require("path");
const { execFile, spawn } = require("child_process");
const {
  LOGS_DIR, WORKTREES_DIR, TIERS,
  readPlan, updatePlan,
  appendBoard, readBoard, activeHolds,
  withLock, readSwarmState, writeSwarmState, scopesOverlap, logDebug,
} = require("./store");
const runners = require("./runners");

const PRIO_RANK = { alta: 0, media: 1, baja: 2 };

function execGit(args, cwd) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
        stdout: String(stdout || "").trim(),
        stderr: String(stderr || "").trim(),
        out: (String(stdout || "") + "\n" + String(stderr || "")).trim(),
      });
    });
  });
}

// Límite de la prueba de --test: una suite completa tarda más que un comando suelto.
const TEST_TIMEOUT_MS = Math.max(1, Number(process.env.PLANNER_TEST_TIMEOUT_MIN) || 10) * 60 * 1000;

function execShell(cmd, cwd, { timeoutMs = TEST_TIMEOUT_MS, env = {}, children = null } = {}) {
  return new Promise((resolve) => {
    // Grupo de procesos propio: al cortarla se cierran también los servicios que haya levantado.
    const child = spawn(cmd, { cwd, shell: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
    children?.add(child);
    let out = "";
    const keep = (d) => { out = (out + String(d)).slice(-16384); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      out += `\n[planner] La prueba pasó de ${Math.round(timeoutMs / 60000)} min y se cortó (PLANNER_TEST_TIMEOUT_MIN lo cambia).`;
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 4000).unref();
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(t);
      children?.delete(child);
      resolve({ ok: !timedOut && code === 0, code: code ?? 1, timedOut, out });
    });
    child.on("error", (err) => {
      clearTimeout(t);
      children?.delete(child);
      resolve({ ok: false, code: 1, timedOut: false, out: out + "\n" + err.message });
    });
  });
}

// El tiempo límite crece con lo que pide la tarjeta: nivel alto y razonamiento alto o max tardan más.
const TIMEOUT_FACTOR = { tier: { alto: 1.5, medio: 1, bajo: 1 }, effort: { bajo: 1, medio: 1, alto: 1.5, max: 2 } };
// Tarjetas que suelen tardar: piden más margen de cuota para no cortarse a la mitad.
const isLongCard = (card) => card.tier === "alto" || ["alto", "max"].includes(card.effort);
function cardTimeoutMs(card, baseMs) {
  if (Number.isInteger(card.minutes) && card.minutes > 0) return card.minutes * 60 * 1000;
  const f = (TIMEOUT_FACTOR.tier[card.tier || "medio"] || 1) * (TIMEOUT_FACTOR.effort[card.effort || "medio"] || 1);
  return Math.round(baseMs * Math.min(3, f));
}

// Cada intérprete recibe 100 puertos propios desde aquí (PLANNER_PORT_START para cambiarlo).
const PORT_START = Number(process.env.PLANNER_PORT_START) || 21000;

function buildWorkerPrompt({ card, plan, repoRoot, boardEntries, testCmd, handoff = null, portBase = 0, ws = null, limitMs = 0 }) {
  const cliPath = path.join(PROJECT_ROOT, "plan", "cli.js");
  const chain = card.chain || [card];
  const tramo = chain.length > 1;
  const idRef = tramo ? "<id>" : card.id;
  const lines = [
    tramo
      ? `Ejecuta en este orden las tarjetas ${chain.map((c) => "#" + c.id).join(" → ")}. Es un tramo: cada una depende de la anterior, así que las haces tú seguidas, en el mismo ${ws?.inPlace ? "lugar" : "worktree"}, y se integran juntas al final. Termina cada tarjeta (todos sus pasos marcados) antes de empezar la siguiente.`
      : `Ejecuta la tarjeta #${card.id}: ${card.title}`,
    `Nivel: ${card.tier || "medio"}${card.effort ? ` · Razonamiento: ${card.effort}` : ""} · Prioridad: ${card.priority || "media"}`,
    card.scope?.length ? `Scope exclusivo (Single Owner, no modifiques archivos fuera de estas rutas): ${card.scope.join(", ")}` : "Scope: exclusivo (sin solape paralelo).",
  ];
  if (limitMs > 0) {
    const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
    lines.push(`Tiempo: ${Math.round(limitMs / 60000)} min, hasta las ${hhmm(Date.now() + limitMs)} (mira la hora con date). Si a las ${hhmm(Date.now() + limitMs * 0.8)} te queda trabajo, ciérralo con un relevo (ver Reglas).`);
  }
  if (handoff) {
    lines.push(
      { timeout: "\n## Relevo por tiempo límite", error: "\n## Relevo por error" }[handoff.reason] || "\n## Relevo por cuota (handoff en caliente)",
      handoff.reason === "timeout"
        ? `El agente anterior (${handoff.prevRunner}) llegó al tiempo límite sin terminar esta tarjeta. Lee primero las notas de la tarjeta (las líneas «Avance:» dicen lo que ya hizo, también fuera del worktree), comprueba ese estado y ve directo a lo que falta: no repitas lo hecho ni la exploración.`
        : handoff.reason === "error"
          ? `El CLI del agente anterior (${handoff.prevRunner}) se cerró con un error a mitad de esta tarjeta.`
          : `El agente anterior (${handoff.prevRunner}) se quedó sin tokens/cuota a mitad de esta tarjeta.`,
      handoff.hadChanges
        ? (ws?.inPlace
          ? "El avance parcial del agente anterior está en los archivos. Antes de reescribir nada, revisa qué cambió en las rutas del scope (`git status` y `git diff` en su repo, si tiene), conserva lo útil y completa los pasos pendientes del checklist."
          : "Tu worktree CONSERVA el avance parcial del agente anterior. Antes de reescribir nada, revisa `git status`, `git log -n 3` y `git diff`" + (ws && ws.repos.length > 1 ? " en cada repo" : "") + ", conserva lo útil y completa los pasos pendientes del checklist.")
        : "El agente anterior falló antes de dejar cambios; ejecuta la tarjeta desde el estado actual del worktree.",
    );
  } else if (ws?.reused) {
    lines.push(
      "\n## Intento anterior",
      "Tu rama ya trae commits de un intento anterior de esta tarjeta (quedó en pausa, detenida o sin integrar: lee el motivo en las notas y en el tablero, p. ej. un «Error en verificación» o lo que faltaba y ya se resolvió). Revisa `git log` y `git diff` contra la rama base, conserva lo hecho, corrige lo que falló y completa los pasos pendientes del checklist: no la rehagas desde cero.",
      ws.stale ? "Tu rama no se pudo poner al día con la rama base porque hay conflictos: mira en la base (`git show <rama base>:<ruta>`) lo que se haya integrado desde entonces." : "Tu rama ya está al día con la rama base.",
    );
  }
  for (const c of chain) {
    if (tramo) lines.push(`\n## Tarjeta #${c.id}: ${c.title}`);
    if (c.notes) lines.push(tramo ? `### Notas\n${c.notes}` : `\n## Notas de la tarjeta\n${c.notes}`);
    if (c.checklist?.length) {
      lines.push(tramo ? `### Checklist de #${c.id}` : "\n## Checklist");
      c.checklist.forEach((s, i) => lines.push(`${i + 1}. [${s.done ? "x" : " "}] ${s.t}`));
    }
  }
  if (plan.decisions?.length) {
    lines.push("\n## Decisiones vigentes (respétalas, no las contradigas)");
    plan.decisions.forEach((d) => lines.push(`- [${d.id}] ${d.text}${d.why ? " — " + d.why.split("\n")[0] : ""}`));
  }
  const relevant = boardEntries.filter((e) => ["contract", "discovery", "merge"].includes(e.kind)).slice(-15);
  if (relevant.length) {
    lines.push("\n## Tablero compartido (hallazgos y contratos recientes de otros agentes)");
    relevant.forEach((e) => lines.push(`- [${e.kind}${e.card ? " " + e.card : ""}] ${e.msg}`));
  }
  lines.push(
    "\n## Reglas del intérprete (orquestación)",
    ...workplaceRules(card, ws),
    `- Marca cada paso del checklist en cuanto lo termines: node "${cliPath}" check ${idRef} <n> (por número${tramo ? ", con el id de su tarjeta" : ""}). Antes de terminar, ejecuta node "${cliPath}" ver ${idRef} ${tramo ? "en cada tarjeta " : ""}y confirma que todo lo hecho está marcado: ${tramo ? "cada" : "la"} tarjeta solo pasa a Hecho con todos ${tramo ? "sus" : "los"} pasos marcados.`,
    "- Si trabajas fuera de tu worktree (servidores, producción, otros repos o carpetas), lo que hagas allí no queda en tu rama: después de cada paso deja node \"" + cliPath + "\" nota " + idRef + " \"Avance: <qué hiciste, dónde y en qué estado quedó>\". Si te relevan, el siguiente sigue desde esas notas en vez de repetirlo.",
    `- Si un paso no puedes hacerlo (por ejemplo, una revisión visual sin navegador), no lo marques: deja node "${cliPath}" nota ${idRef} "Paso <n> pendiente: <motivo>" y sigue con el resto.`,
    `- Para publicar contratos o hallazgos: node "${cliPath}" post contract "…" --tarjeta ${idRef}`,
    `- Si algo bloquea la tarea o falta una decisión del usuario, NO improvises: ejecuta node "${cliPath}" hold ${tramo ? "<id de la tarjeta bloqueada>" : card.id} "Falta: <contrato, función o archivo exacto> · Dónde: <ruta> · Para: <qué necesitas hacer con ello>" y detente.${tramo ? " Lo que ya terminaste de las tarjetas anteriores se integra igual." : ""} Sé concreto: el compositor junta las pausas con la misma causa y las resuelve de una vez.`,
    ...(card.scope?.length ? [`- Si necesitas cambiar un archivo concreto fuera de tu scope, pídelo ANTES de tocarlo: node "${cliPath}" ampliar ${idRef} <ruta> --por "motivo". Si responde ✓, es tuyo y sigues; si lo rechaza, no lo toques y haz lo que diga la respuesta (si otra tarjeta lo tiene, será una pausa con --espera, que se levanta sola).`] : []),
    ...(limitMs > 0 ? [`- Si no vas a terminar a tiempo, no esperes al corte: deja el código coherente, marca los pasos hechos, ejecuta node "${cliPath}" nota ${idRef} "Relevo: <qué falta y por dónde seguir>" y termina. Otro intérprete sigue desde tu worktree.`] : []),
    "- Antes de pausar, comprueba que lo que falta no está ya en el tablero como contrato o hallazgo de otra tarjeta.",
    portBase ? `- Otros intérpretes trabajan a la vez en esta máquina. Si levantas servicios para probar (servidor, base de datos, front…), usa SOLO puertos de tu rango ${portBase}–${portBase + 99} (variable de entorno PLANNER_PORT_BASE=${portBase}), nunca los puertos por defecto del proyecto; si el proyecto no deja elegir puerto, pásale el tuyo por variable de entorno o argumento. Apágalos al terminar.` : "",
    testCmd ? `- Antes de terminar, verifica tu trabajo ejecutando: ${testCmd}` : "- Verifica tu cambio antes de terminar.",
    "- NO modifiques ni hagas commit de plan/data/plan.json a mano (usa la CLI de arriba).",
  );
  return lines.join("\n");
}

// Dónde trabaja el intérprete, dicho según el caso (worktree único, varios repos o en la carpeta).
const DEPS_RULE = "- Las dependencias instaladas del repo principal ya están en tu worktree (node_modules enlazado, vendor y .env copiados): úsalas para probar y no reinstales. Si necesitas una dependencia nueva, déjalo en una nota en vez de instalarla.";

function workplaceRules(card, ws) {
  return [...workplaceBase(card, ws), ...(ws && !ws.inPlace ? [DEPS_RULE] : [])];
}

function workplaceBase(card, ws) {
  if (!ws || (ws.repos.length === 1 && !ws.repos[0].rel)) return [`- Trabajas en un git worktree aislado en la rama plan/${card.id}. NO hagas git merge ni cambies de rama.`];
  if (ws.inPlace) return [
    `- Trabajas directamente en la carpeta del proyecto (${PROJECT_ROOT}): las rutas de tu scope no están dentro de un repo git que se pueda aislar.`,
    "- Toca solo las rutas de tu scope. NO hagas commit, merge ni cambies de rama: otros pueden estar trabajando en el resto de la carpeta.",
  ];
  const names = ws.repos.map((r) => r.rel).join(", ");
  return [
    `- Trabajas en una copia aislada del workspace (${ws.cwd}). ${ws.repos.length > 1 ? `Las carpetas ${names} son git worktrees de sus repos` : `La carpeta ${names} es un git worktree de su repo`}, en la rama plan/${card.id}, en la misma ruta que en el workspace: las rutas del scope valen tal cual.`,
    `- El resto del workspace no está en esta copia. Si necesitas leer otra carpeta, está en ${PROJECT_ROOT}: solo léela, no la modifiques.`,
    "- NO hagas git merge, push ni cambies de rama. El integrador hace commit y fusiona cada repo al terminar.",
  ];
}

function phaseRankMap(plan) {
  const map = new Map();
  (plan.phases || []).forEach((p, i) => map.set(p.id, i));
  return map;
}

function findReadyCards(plan, { planFilter, cardFilter, inFlightCards, holds, allowUnscoped, failedCards = new Set() }) {
  const doneCol = (plan.columns[plan.columns.length - 1] || {}).id || "hecho";
  const doneIds = new Set(plan.cards.filter((c) => c.col === doneCol).map((c) => c.id));
  const globalHold = holds.some((h) => !h.card);
  if (globalHold) return [];
  const heldCards = new Set(holds.filter((h) => h.card).map((h) => h.card));
  const pRank = phaseRankMap(plan);

  const candidates = plan.cards
    .filter((c) => {
      if (failedCards.has(c.id)) return false;
      if (cardFilter && c.id !== cardFilter) return false;
      if (planFilter && c.plan !== planFilter) return false;
      if (c.col !== "listo") return false;
      if (inFlightCards.some((x) => x.id === c.id)) return false;
      if (heldCards.has(c.id)) return false;
      const deps = Array.isArray(c.depends) ? c.depends : [];
      if (deps.some((d) => !doneIds.has(d))) return false;
      if (deps.some((d) => heldCards.has(d))) return false;
      return true;
    })
    .sort((a, b) => {
      const pa = a.phase && pRank.has(a.phase) ? pRank.get(a.phase) : 9999;
      const pb = b.phase && pRank.has(b.phase) ? pRank.get(b.phase) : 9999;
      if (pa !== pb) return pa - pb;
      const ra = PRIO_RANK[a.priority] ?? 1, rb = PRIO_RANK[b.priority] ?? 1;
      if (ra !== rb) return ra - rb;
      return 0;
    });

  // Tramos: una tarjeta cuyo único sucesor solo espera por ella se ejecuta con él en el mismo intérprete.
  const tramos = candidates.map((c) => (cardFilter ? null : tramoFrom(plan, c, { planFilter, heldCards, failedCards, doneIds })));

  // Selección sin solape de scope (Single Owner) frente a tarjetas en curso y entre candidatas
  const selected = [];
  const activeScopes = inFlightCards.map((c) => c.scope || []);
  for (const [i, c0] of candidates.entries()) {
    const clash = (x) => activeScopes.some((other) => scopesOverlap(x.scope || [], other, { allowUnscoped }));
    // Si el tramo choca con lo que ya corre pero la tarjeta sola no, va sola.
    const c = tramos[i] && !clash(tramos[i]) ? tramos[i] : c0;
    const sc = c.scope || [];
    if (clash(c)) continue;
    selected.push(c);
    activeScopes.push(sc);
  }
  return selected;
}

// Pausas con --espera que ya pueden seguir: las tarjetas que tenían sus archivos se integraron (o ya no
// existen). Si dos pausas se esperan entre sí, sigue primero la más antigua. La que aún corre no cuenta:
// su intérprete todavía está cerrando.
function freedWaits(plan, holds, board, runningIds = []) {
  const doneCol = (plan.columns[plan.columns.length - 1] || {}).id || "hecho";
  const waits = new Map(holds.filter((h) => h.card && h.wait?.cards?.length).map((h) => [h.card, h]));
  const blockers = (h) => h.wait.cards.filter((id) => {
    const c = plan.cards.find((x) => x.id === id);
    return c && c.col !== doneCol && !board.some((e) => e.kind === "merge" && e.card === id && e.ts >= h.ts);
  });
  const reach = (id, seen = new Set()) => {
    for (const b of waits.has(id) ? blockers(waits.get(id)) : []) if (!seen.has(b)) { seen.add(b); reach(b, seen); }
    return seen;
  };
  return [...waits.values()].filter((h) => {
    if (runningIds.includes(h.card) || plan.cards.find((c) => c.id === h.card)?.col !== "listo") return false;
    const left = blockers(h);
    const loop = [...reach(h.card)].filter((id) => reach(id).has(h.card));
    return left.every((id) => loop.includes(id)) && loop.every((id) => waits.get(id).ts >= h.ts);
  });
}

// Tramo: si la única tarjeta pendiente que depende de esta solo espera por ella (y por las anteriores del
// tramo), correrla aparte no gana paralelismo: tendría que esperar su integración y un intérprete nuevo que
// relea el repo. Va seguida en el mismo intérprete, worktree e integración. PLANNER_TRAMO_MAX=1 lo desactiva.
const TRAMO_MAX = Math.max(1, Math.min(8, Number(process.env.PLANNER_TRAMO_MAX) || 4));
const TIER_RANK = { bajo: 0, medio: 1, alto: 2 };
const EFFORT_RANK = { bajo: 0, medio: 1, alto: 2, max: 3 };
const sameList = (a = [], b = []) => a.length === b.length && a.every((x, i) => x === b[i]);

function tramoFrom(plan, lead, { planFilter, heldCards, failedCards, doneIds, max = TRAMO_MAX }) {
  const chain = [lead];
  const inChain = new Set([lead.id]);
  const pending = plan.cards.filter((c) => !doneIds.has(c.id) && (!planFilter || c.plan === planFilter));
  const scoped = Boolean((lead.scope || []).filter(Boolean).length);
  while (chain.length < max) {
    const last = chain[chain.length - 1];
    const next = pending.filter((c) => (c.depends || []).includes(last.id));
    if (next.length !== 1) break; // nadie más, o varias que pueden correr en paralelo: el tramo acaba aquí
    const y = next[0];
    if (y.col !== "listo" || heldCards.has(y.id) || failedCards.has(y.id) || inChain.has(y.id)) break;
    if ((y.depends || []).some((d) => !doneIds.has(d) && !inChain.has(d))) break;
    // Mismo modo de trabajo (worktree o carpeta) y sin modelos fijados distintos por el compositor.
    if (Boolean((y.scope || []).filter(Boolean).length) !== scoped) break;
    if ((y.models?.length || lead.models?.length) && !sameList(y.models, lead.models)) break;
    chain.push(y);
    inChain.add(y.id);
  }
  if (chain.length === 1) return null;
  const pickMax = (key, rank, def) => chain.map((c) => c[key] || def).reduce((a, b) => ((rank[b] ?? 0) > (rank[a] ?? 0) ? b : a));
  const effort = chain.some((c) => c.effort) ? pickMax("effort", EFFORT_RANK, "medio") : "";
  return {
    ...lead,
    chain,
    tier: pickMax("tier", TIER_RANK, "medio"),
    ...(effort ? { effort } : {}),
    scope: scoped ? [...new Set(chain.flatMap((c) => (c.scope || []).filter(Boolean)))] : [],
  };
}

// Paralelo útil: cuántas tarjetas pendientes pueden ir a la vez según sus dependencias (el máximo de
// tarjetas en un mismo escalón del grafo, contando un tramo como una), con tope en lo que dan los CLIs
// del grupo (PLANNER_MAX_PER_CLI cada uno) y en 6. Más intérpretes que eso solo esperan.
function usefulParallel(plan, { planFilter = "", hiveId = "" } = {}) {
  const doneCol = (plan.columns[plan.columns.length - 1] || {}).id || "hecho";
  const pending = plan.cards.filter((c) => c.col !== doneCol && ["listo", "curso"].includes(c.col) && (!planFilter || c.plan === planFilter));
  if (!pending.length) return { width: 0, cap: 0, proposed: 0 };
  const byId = new Map(pending.map((c) => [c.id, c]));
  const dependents = new Map();
  for (const c of pending) for (const d of c.depends || []) if (byId.has(d)) dependents.set(d, [...(dependents.get(d) || []), c.id]);
  // Escalón = largo del camino de dependencias pendientes que lleva a la tarjeta.
  const level = new Map();
  const lv = (id, seen = new Set()) => {
    if (level.has(id)) return level.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    const deps = (byId.get(id).depends || []).filter((d) => byId.has(d));
    const v = deps.length ? 1 + Math.max(...deps.map((d) => lv(d, seen))) : 0;
    level.set(id, v);
    return v;
  };
  // Una tarjeta que es la única sucesora de su única dependencia pendiente va en el tramo de esta: no suma.
  const counted = pending.filter((c) => {
    const deps = (c.depends || []).filter((d) => byId.has(d));
    return !(deps.length === 1 && (dependents.get(deps[0]) || []).length === 1);
  });
  const perLevel = new Map();
  for (const c of counted) { const l = lv(c.id); perLevel.set(l, (perLevel.get(l) || 0) + 1); }
  const width = Math.max(1, ...perLevel.values());
  const r = runners.readRunners();
  const tiers = runners.getTiersForGroup(r, hiveId);
  const clis = new Set(["alto", "medio", "bajo"].flatMap((t) => (tiers[t] || []).map((spec) => String(spec).split(":")[0])));
  const perCli = Number(process.env.PLANNER_MAX_PER_CLI) || 3;
  const cap = Math.min(6, Math.max(1, clis.size * perCli));
  return { width, cap, proposed: Math.min(width, cap) };
}

function releaseExpiredLeases(ttlMs, hiveId = "") {
  updatePlan((S) => {
    const now = Date.now();
    for (const c of S.cards) {
      if (!c.lease || !c.lease.startedAt) continue;
      const exp = Date.parse(c.lease.startedAt) + (c.lease.ttlMs || ttlMs);
      if (exp <= now && c.col === "curso") {
        delete c.lease;
        c.col = "listo";
        appendBoard({ kind: "info", card: c.id, hiveId, msg: "Lease expirado; tarjeta devuelta a Listo" });
      }
    }
  });
}

async function cleanupWorktree(repoRoot, wtPath, branch, deleteBranch) {
  await execGit(["worktree", "remove", "--force", wtPath], repoRoot);
  try { fs.rmSync(wtPath, { recursive: true, force: true }); } catch {}
  if (deleteBranch) await execGit(["branch", "-D", branch], repoRoot);
}

async function prepareWorktree(repoRoot, cardId, { reuse = false } = {}) {
  fs.mkdirSync(WORKTREES_DIR, { recursive: true });
  const wtPath = path.join(WORKTREES_DIR, cardId);
  const branch = `plan/${cardId}`;
  if (reuse && fs.existsSync(wtPath)) {
    const ok = await execGit(["rev-parse", "--is-inside-work-tree"], wtPath);
    if (ok.ok) return { wtPath, branch, reused: true };
  }
  const res = await addWorktree(repoRoot, wtPath, branch);
  if (!res.ok) throw new Error(`No se pudo crear worktree ${branch}: ${res.out}`);
  return { wtPath, branch, reused: res.resumed, stale: Boolean(res.stale) };
}

// Commit con lo que haya sin guardar en un worktree (nunca plan/data). Devuelve si había algo.
async function saveWip(wtPath, msg) {
  // Con una fusión a medias (la abre el integrador) no se guarda: metería marcas de conflicto, y lo de la
  // tarjeta ya está en commits.
  if ((await execGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], wtPath)).ok) return false;
  const add = () => execGit(["add", "-A", "--", ".", ":!plan/data"], wtPath);
  let res = await add();
  if (!res.ok && /index\.lock/.test(res.out)) {
    // Un git del intérprete cortado a la mitad deja su candado; ese intérprete ya no existe.
    const lock = await execGit(["rev-parse", "--path-format=absolute", "--git-path", "index.lock"], wtPath);
    if (lock.ok) fs.rmSync(lock.stdout, { force: true });
    res = await add();
  }
  if (!res.ok) throw new Error(`no se pudo guardar el avance: ${res.out}`);
  if ((await execGit(["diff", "--cached", "--quiet"], wtPath)).ok) return false;
  const cm = await execGit(["commit", "--no-verify", "-m", msg], wtPath);
  if (!cm.ok) throw new Error(`no se pudo guardar el avance: ${cm.out}`);
  return true;
}

// Worktree que dejó una ejecución que murió de golpe (kill -9, apagón): guarda su avance antes de rehacerlo.
// Se comprueba que sea el worktree de esa rama: una carpeta suelta resolvería al repo principal.
async function rescueWorktree(wtPath, branch) {
  if (!fs.existsSync(wtPath)) return;
  const top = await execGit(["rev-parse", "--show-toplevel"], wtPath);
  const head = await execGit(["symbolic-ref", "--short", "HEAD"], wtPath);
  if (!top.ok || fs.realpathSync(top.stdout) !== fs.realpathSync(wtPath) || head.stdout !== branch) return;
  await saveWip(wtPath, `wip(${branch.replace(/^plan\//, "")}): avance recuperado de una ejecución cortada`);
}

// Crea el worktree de una tarjeta. Si su rama ya trae commits propios (un intento anterior que falló al
// verificar o se cortó en otra ejecución), sigue sobre esa rama en vez de borrarla: es trabajo hecho.
async function addWorktree(repoRoot, wtPath, branch) {
  await rescueWorktree(wtPath, branch);
  await cleanupWorktree(repoRoot, wtPath, branch, false);
  await execGit(["worktree", "prune"], repoRoot);
  const ahead = await execGit(["rev-list", "--count", `HEAD..${branch}`], repoRoot);
  if (ahead.ok && +ahead.stdout > 0) {
    const res = await execGit(["worktree", "add", wtPath, branch], repoRoot);
    if (res.ok) {
      // Al día con la base: lo que la tarjeta esperaba (un contrato, otro archivo) suele estar ya integrado allí.
      const head = await execGit(["rev-parse", "HEAD"], repoRoot);
      const rb = await execGit(["rebase", head.stdout], wtPath);
      if (!rb.ok) await execGit(["rebase", "--abort"], wtPath);
      return { ...res, resumed: true, stale: !rb.ok };
    }
  }
  await execGit(["branch", "-D", branch], repoRoot);
  return { ...(await execGit(["worktree", "add", "-b", branch, wtPath, "HEAD"], repoRoot)), resumed: false };
}

// Un worktree nuevo no trae lo que git ignora: sin node_modules, vendor ni .env, el intérprete no puede
// probar y pierde minutos instalando. Se traen del repo principal: node_modules como enlace (es grande y
// Node resuelve bien los enlaces), vendor copiado (el autoload de Composer usa rutas relativas a su
// carpeta real) y los .env copiados. Lo traído se excluye de git para que nunca entre en un commit.
const DEP_LINK = new Set(["node_modules"]);
const DEP_COPY = new Set(["vendor"]);
const isEnvFile = (name) => /^\.env(\.[\w-]+)?$/.test(name) && !/\.(example|sample|dist|template)$/.test(name);

async function provisionDeps(repoRoot, wtPath) {
  const ls = await execGit(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], repoRoot);
  if (!ls.ok) return [];
  const brought = [];
  for (const raw of ls.stdout.split("\0").filter(Boolean)) {
    const rel = raw.replace(/\/$/, "");
    const name = path.basename(rel);
    const isDir = raw.endsWith("/");
    const kind = isDir && DEP_LINK.has(name) ? "link" : isDir && DEP_COPY.has(name) ? "copy" : !isDir && isEnvFile(name) ? "file" : "";
    if (!kind || rel.split("/").some((p) => DEP_LINK.has(p) && p !== name)) continue;
    const src = path.join(repoRoot, rel);
    const dst = path.join(wtPath, rel);
    if (fs.existsSync(dst) || !fs.existsSync(path.dirname(dst))) continue;
    try {
      if (kind === "link") fs.symlinkSync(src, dst, "dir");
      else fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      brought.push(rel);
    } catch {}
  }
  if (brought.length) {
    const common = await execGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoRoot);
    if (common.ok) {
      const file = path.join(common.stdout, "info", "exclude");
      let cur = "";
      try { cur = fs.readFileSync(file, "utf8"); } catch {}
      const have = new Set(cur.split("\n"));
      // Sin barra final: así también ignora el enlace, que para git no es una carpeta.
      const add = brought.map((r) => "/" + r).filter((l) => !have.has(l));
      if (add.length) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, (cur && !cur.endsWith("\n") ? "\n" : "") + "# planner: dependencias traídas a los worktrees\n" + add.join("\n") + "\n");
      }
    }
  }
  return brought;
}

// Carpeta de trabajo que agrupa varios repos git sin serlo ella misma (p. ej. un workspace con
// frontend/ y backend/ como repos propios). Cada tarjeta trabaja en los repos que toca su scope.
const PROJECT_ROOT = path.resolve(__dirname, "..");

async function gitTopOf(p) {
  let d = path.resolve(PROJECT_ROOT, p);
  while (!fs.existsSync(d) && d !== path.dirname(d)) d = path.dirname(d);
  try { if (!fs.statSync(d).isDirectory()) d = path.dirname(d); } catch { return null; }
  const r = await execGit(["rev-parse", "--show-toplevel"], d);
  return r.ok ? path.resolve(r.stdout) : null;
}

async function branchOf(root) {
  const br = await execGit(["rev-parse", "--abbrev-ref", "HEAD"], root);
  return br.ok && br.stdout !== "HEAD" ? br.stdout : "";
}

// Repos de una tarjeta en un workspace sin git en la raíz. null: no hay repo que aislar
// (sin scope, o con rutas fuera de todo repo) y la tarjeta trabaja en la propia carpeta.
async function cardRepos(card) {
  const scope = (card.scope || []).filter(Boolean);
  if (!scope.length) return null;
  const repos = new Map();
  for (const s of scope) {
    const top = await gitTopOf(s);
    const rel = top ? path.relative(PROJECT_ROOT, top) : "";
    if (!top || !rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    if (!repos.has(top)) {
      const baseBranch = await branchOf(top);
      if (!baseBranch) return null;
      repos.set(top, { root: top, rel, baseBranch });
    }
  }
  return [...repos.values()];
}

// Prepara dónde trabaja la tarjeta: { cwd, repos:[{root, rel, baseBranch, wtPath, branch}], inPlace, reused }.
// - Raíz con git: un worktree del repo, como siempre.
// - Workspace de varios repos: una carpeta con un worktree por repo, en la misma ruta relativa,
//   así las rutas del scope valen tal cual.
// - Sin repo que aislar: en la carpeta del proyecto, sin ramas.
async function prepareWorkspace(project, card, { reuse = false } = {}) {
  const branch = `plan/${card.id}`;
  if (project.single) {
    const wt = await prepareWorktree(project.single.root, card.id, { reuse });
    await provisionDeps(project.single.root, wt.wtPath);
    return { cwd: wt.wtPath, reused: wt.reused, stale: Boolean(wt.stale), inPlace: false, repos: [{ ...project.single, rel: "", wtPath: wt.wtPath, branch }] };
  }
  const repos = await cardRepos(card);
  if (!repos) return { cwd: PROJECT_ROOT, reused: false, inPlace: true, repos: [] };
  const base = path.join(WORKTREES_DIR, card.id);
  const list = repos.map((r) => ({ ...r, wtPath: path.join(base, r.rel), branch }));
  if (reuse && fs.existsSync(base)) {
    let all = true;
    for (const r of list) if (!fs.existsSync(r.wtPath) || !(await execGit(["rev-parse", "--is-inside-work-tree"], r.wtPath)).ok) all = false;
    if (all) {
      for (const r of list) await provisionDeps(r.root, r.wtPath);
      return { cwd: base, reused: true, inPlace: false, repos: list };
    }
  }
  for (const r of list) await cleanupWorktree(r.root, r.wtPath, branch, false);
  try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
  const made = [];
  let resumed = false, stale = false;
  for (const r of list) {
    fs.mkdirSync(path.dirname(r.wtPath), { recursive: true });
    const res = await addWorktree(r.root, r.wtPath, branch);
    if (!res.ok) {
      for (const m of made) await cleanupWorktree(m.root, m.wtPath, branch, false);
      throw new Error(`No se pudo crear el worktree de ${r.rel} (${branch}): ${res.out}`);
    }
    if (res.resumed) resumed = true;
    if (res.stale) stale = true;
    made.push(r);
  }
  for (const r of list) await provisionDeps(r.root, r.wtPath);
  return { cwd: base, reused: resumed, stale, inPlace: false, repos: list };
}

async function cleanupWorkspace(ws, deleteBranch) {
  if (!ws || ws.inPlace) return;
  for (const r of ws.repos) await cleanupWorktree(r.root, r.wtPath, r.branch, deleteBranch);
  if (ws.cwd !== ws.repos[0]?.wtPath) { try { fs.rmSync(ws.cwd, { recursive: true, force: true }); } catch {} }
}

// Huella de lo que cambió en los worktrees: sirve para saber si un intérprete avanza aunque su CLI no
// escriba nada hasta terminar (claude -p) ni haya marcado pasos.
async function worktreeSig(ws) {
  const parts = [];
  for (const r of ws.repos) {
    const head = await execGit(["rev-parse", "HEAD"], r.wtPath);
    const st = await execGit(["status", "--porcelain", "-uall", "--", ".", ":!plan/data"], r.wtPath);
    if (!st.ok) return null;
    const files = st.stdout.split("\n").filter(Boolean).slice(0, 500).map((l) => {
      const file = l.trim().replace(/^\S+\s+/, "").replace(/^.* -> /, "").replace(/^"|"$/g, "");
      let m = 0;
      try { m = fs.statSync(path.join(r.wtPath, file)).mtimeMs; } catch {}
      return l + m;
    });
    parts.push(head.stdout, ...files);
  }
  return parts.join("\n");
}

const repoLabel = (r) => (r.rel ? `${r.rel}@${r.baseBranch}` : r.baseBranch);

function spawnRunnerProcess({ cliObj, model, effort = "", prompt, cwd, logFile, timeoutMs, activeChildren, hiveId = "", cardId = "", slot = 0, portBase = 0, extend = null }) {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const { bin, args } = runners.buildCommand(cliObj, model, prompt, { effort });
    const logStream = fs.createWriteStream(logFile, { flags: "a" });
    logStream.write(`\n=== ${new Date().toISOString()} · ${cliObj.id}:${model}${effort ? ` (razonamiento: ${effort})` : ""} ===\n$ ${bin} ${args.map((a) => (a.length > 80 ? a.slice(0, 77) + "..." : a)).join(" ")}\n\n`);
    const started = Date.now();
    // Grupo de procesos propio: al cortarlo se cierran también los servicios que haya levantado.
    const child = spawn(bin, args, {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PLANNER_AGENT: `${cliObj.id}:${model}`,
        ...(hiveId ? { PLANNER_HIVE: hiveId } : {}),
        ...(cardId ? { PLANNER_CARD: cardId, PLANNER_SLOT: String(slot) } : {}),
        ...(portBase ? { PLANNER_PORT_BASE: String(portBase) } : {}),
      },
    });
    activeChildren.add(child);
    let tail = "";
    let lastOutAt = 0; // sin salida todavía: arrancar no cuenta como avance
    const onData = (chunk) => {
      lastOutAt = Date.now();
      const s = String(chunk);
      logStream.write(s);
      tail = (tail + s).slice(-12000);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    let timedOut = false;
    // Al llegar al límite, extend() puede dar más tiempo a quien sigue avanzando (devuelve ms; 0 = cortar).
    const onTimeout = () => {
      const extra = extend ? extend({ idleMs: Date.now() - lastOutAt }) : 0;
      if (extra > 0 && !done) { timer = setTimeout(onTimeout, extra); return; }
      timedOut = true;
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 4000);
    };
    let timer = setTimeout(onTimeout, timeoutMs);

    let done = false;
    const finish = (code, errMsg = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      if (errMsg) { tail += "\n" + errMsg; logStream.write("\n[error] " + errMsg + "\n"); }
      logStream.end();
      resolve({ ok: !timedOut && code === 0, code: code ?? 1, timedOut, durationMs: Date.now() - started, tail });
    };
    child.on("close", (code) => finish(code));
    // Si un nieto dejó la salida abierta, «close» no llega: tras salir el proceso, espera un poco y sigue.
    child.on("exit", (code) => setTimeout(() => { killTree(child, "SIGKILL"); finish(code); }, 3000));
    child.on("error", (err) => finish(1, err.message));
  });
}

function killTree(child, sig) {
  try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig); else child.kill(sig); }
  catch { try { child.kill(sig); } catch {} }
}

async function runSwarm(opts = {}) {
  const maxParallel = Math.max(1, Math.min(12, Number(opts.maxParallel) || 3));
  const timeoutMs = Math.max(1, Number(opts.timeoutMin) || 15) * 60 * 1000;
  const hiveId = opts.hiveId || process.env.PLANNER_HIVE || "";
  if (hiveId && (!/^a\d+-\d+$/.test(hiveId) || !require("./chat").readChats().agents.some(a => a.role === "brain" && a.hiveId === hiveId)))
    throw new Error("El grupo de orquestación indicado no existe.");
  if (process.env.PLANNER_HIVE && hiveId !== process.env.PLANNER_HIVE) throw new Error("El compositor pertenece a otro grupo de orquestación.");
  const planFilter = opts.plan || "";
  const cardFilter = opts.card || "";
  const testCmd = opts.testCmd || "";
  const allowUnscoped = Boolean(opts.allowUnscoped);
  const dryRun = Boolean(opts.dryRun);
  const skipQuota = Boolean(opts.skipQuota);
  const minQuotaPct = opts.minQuotaPct != null ? Number(opts.minQuotaPct) : null;
  const log = opts.log || ((m) => console.log(m));

  // 1. Repositorio Git: la raíz del proyecto, o los repos de cada carpeta si la raíz no lo es (workspace).
  const top = await execGit(["rev-parse", "--show-toplevel"], PROJECT_ROOT);
  const repoRoot = top.ok ? top.stdout : PROJECT_ROOT;
  const baseBranch = top.ok ? (await branchOf(repoRoot)) || "main" : "";
  const project = top.ok ? { single: { root: repoRoot, rel: "", baseBranch } } : { single: null };
  const baseLabel = baseBranch || "cada repo del workspace";

  // 2. Verificar runners + cuotas reales antes de asignar tarjetas
  let rData = runners.readRunners();
  if (!rData.scannedAt) {
    log("No hay inventario de CLIs todavía; ejecutando escaneo bruto…");
    rData = await runners.scan();
  }
  if (!runners.isClassifiedForGroup(rData, hiveId)) {
    log("Los modelos del grupo aún no están clasificados; consultando ranking de Artificial Analysis…");
    try {
      const ranked = await runners.rankFromLeaderboard({ hiveId });
      rData = ranked.data;
      log(`✓ Clasificación automática lista (${ranked.matched} modelos · líder ${ranked.leader.name} ${ranked.leader.score})`);
    } catch (err) {
      log(`⚠ No se pudo obtener el ranking automático (${err.message}).`);
      log(runners.formatSummary(rData, { raw: true, hiveId }));
      log(`\nClasifica con: node plan/cli.js rank${hiveId ? " --grupo " + hiveId : ""}  (o manual: node plan/cli.js classify '{"alto":[...],"medio":[...],"bajo":[...]}')`);
      return { ok: false, reason: "unclassified" };
    }
  }
  if (!skipQuota) {
    rData = await runners.refreshQuotas({ force: Boolean(opts.refreshQuota) });
  }
  const unc = runners.unclassifiedReport(rData, { hiveId });
  if (unc.missingClis.length) {
    log(`⚠ Aviso: hay CLIs autenticados sin modelos clasificados (${unc.missingClis.join(", ")}). Usa 'node plan/cli.js rank' o 'classify' para aprovecharlos.`);
  }

  // 3. Dry-run: muestra qué ola arrancaría ahora sin tocar nada
  if (dryRun) {
    const { plan } = readPlan();
    const board = readBoard({ limit: 0, hiveId });
    const all = activeHolds(board);
    const freed = freedWaits(plan, all, board);
    const holds = all.filter((h) => !freed.includes(h));
    const ready = findReadyCards(plan, { planFilter, cardFilter, inFlightCards: [], holds, allowUnscoped });
    log(`# Dry-run orquestación${hiveId ? " (" + hiveId + ")" : ""} · rama base: ${baseLabel} · paralelo máx: ${maxParallel} · cuota mín: ${minQuotaPct ?? rData.minQuotaPct}%`);
    const up = usefulParallel(plan, { planFilter, hiveId });
    if (up.width) log(`Paralelo útil según dependencias: ${up.proposed}${up.width > up.cap ? ` (podrían ir ${up.width}, pero los CLIs del grupo dan para ${up.cap})` : ""}${up.proposed !== maxParallel ? ` · configurado: ${maxParallel}` : ""}`);
    if (holds.length) log(`Holds activos: ${holds.map((h) => `[${h.card || "GLOBAL"}] ${h.msg}`).join(" · ")}`);
    if (!ready.length) {
      log("Ninguna tarjeta lista y desbloqueada para lanzar ahora.");
      return { ok: true, ready: [] };
    }
    log(`Tarjetas lanzables en esta ola (${Math.min(ready.length, maxParallel)}/${ready.length}):`);
    const inFlight = {};
    for (const c of ready.slice(0, maxParallel)) {
      const tier = c.tier || "medio";
      const pick = runners.pickRunner(tier, { allowFallbackTier: true, inFlight, minQuotaPct, hiveId, prefer: c.models || [], long: isLongCard(c) });
      if (pick) inFlight[pick.spec] = (inFlight[pick.spec] || 0) + 1;
      const qStr = pick?.quota ? ` (${pick.quota.remainingPct}% cuota)` : "";
      const scStr = pick?.ranking ? ` [${pick.ranking.score}]` : "";
      const efStr = c.effort ? ` · raz. ${c.effort}` : "";
      const why = !pick ? "" : pick.preferred ? " (elegido por el compositor)" : pick.tier !== tier ? ` (sube a ${pick.tier}: su nivel no tiene cuota)` : "";
      const repos = project.single ? null : await cardRepos(c);
      const whereStr = project.single ? "" : repos ? ` · repos: ${repos.map(repoLabel).join(", ")}` : " · en la carpeta del proyecto (sin repo que aislar)";
      const tramoStr = c.chain ? ` · tramo ${c.chain.map((x) => x.id).join(" → ")} (un intérprete, una integración)` : "";
      log(`  - [${c.id}] ${c.title}${tramoStr} · tier ${tier}${efStr} → ${pick ? pick.spec + scStr + qStr + why : "SIN RUNNER CON CUOTA EN TIER " + tier + " NI SUPERIORES"} · scope: ${(c.scope || []).join(", ") || "exclusivo"}${whereStr}`);
    }
    return { ok: true, ready };
  }

  // 4. Estado en vivo y manejo de señales
  const startedAt = new Date().toISOString();
  const workers = new Map(); // cardId -> info
  const activeChildren = new Set();
  const triedByCard = new Map(); // cardId -> Set(spec)
  const exhaustedClisByCard = new Map(); // cardId -> Set(cliId)
  const handoffByCard = new Map(); // cardId -> { prevRunner, hadChanges }
  const failedCards = new Set();
  const untouchedCards = new Set(); // tarjetas de un tramo que su intérprete dejó sin empezar (una segunda vez no se relanzan)
  const stats = { completed: 0, failed: 0, retried: 0, handoffs: 0, merges: 0 };
  let stopping = false;
  let mergeChain = Promise.resolve();

  const syncState = (running = true) => {
    const obj = {};
    for (const [k, v] of workers.entries()) obj[k] = v;
    writeSwarmState({ hiveId, running, pid: running ? process.pid : null, startedAt, baseBranch, plan: planFilter, maxParallel, workers: obj, stats });
  };

  const onStop = () => {
    if (stopping) return;
    stopping = true;
    log("Deteniendo ejecución…");
    for (const ch of activeChildren) killTree(ch, "SIGTERM");
    updatePlan((S) => {
      for (const cid of [...workers.values()].flatMap((w) => w.chain || [w.cardId])) {
        const c = S.cards.find((x) => x.id === cid);
        if (c && c.col === "curso") { delete c.lease; c.col = "listo"; }
      }
    });
    syncState(true);
  };
  withLock(() => {
    if (readSwarmState().running) throw new Error("Ya hay una ejecución activa en el proyecto.");
    syncState(true);
  });
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  // Cuota en vivo: mientras corre la orquestación se vuelve a preguntar a cada CLI
  // (cada uno con su propia antigüedad máxima) y se avisa en el muro cuando uno se agota o vuelve.
  // Cada grupo de cuota va por separado: que se agoten los modelos de terceros de grok no frena a los propios.
  const quotaLow = new Map(); // "cli · grupo" -> boolean
  const checkQuotaCrossings = (d) => {
    const thr = minQuotaPct ?? d.minQuotaPct ?? runners.DEFAULT_MIN_QUOTA_PCT;
    for (const c of runners.quotaSummary(d)) {
      for (const g of c.groups) {
        const blocking = g.windows.filter((q) => !q.payAsYouGo && typeof q.remainingPct === "number");
        if (!blocking.length) continue;
        const min = blocking.reduce((a, b) => (b.remainingPct < a.remainingPct ? b : a));
        const low = min.remainingPct < thr;
        const key = c.groups.length > 1 ? `${c.cli} · ${g.label}` : c.cli;
        const was = quotaLow.get(key);
        quotaLow.set(key, low);
        if (was === undefined || was === low) continue;
        const reset = min.resetAt ? ` · vuelve ${String(min.resetAt).replace("T", " ").slice(0, 16)}` : "";
        appendBoard({ kind: "quota", runner: c.cli, hiveId, msg: low
          ? `${key} bajó a ${min.remainingPct}% (${min.window}); deja de recibir tarjetas${reset}`
          : `${key} recuperó cuota (${min.remainingPct}% ${min.window}); vuelve a recibir tarjetas` });
      }
    }
  };
  checkQuotaCrossings(rData);
  let quotaBusy = false;
  const quotaTimer = skipQuota ? null : setInterval(() => {
    if (quotaBusy || stopping) return;
    quotaBusy = true;
    runners.refreshQuotas().then(checkQuotaCrossings).catch(() => {}).finally(() => { quotaBusy = false; });
  }, 60 * 1000);
  quotaTimer?.unref?.();

  appendBoard({ kind: "info", agent: "swarm", hiveId, msg: `Orquestación iniciada (máx ${maxParallel} en paralelo, rama ${baseLabel}${planFilter ? ", plan " + planFilter : ""})` });

  // Cola Single-Writer para integrar ramas a la rama base una por una. El commit y la primera prueba van
  // antes, en el worktree de cada intérprete y en paralelo: en la cola solo queda lo que toca la rama base.
  function enqueueMerge(job) {
    const onErr = async (err) => {
      appendBoard({ kind: "error", card: job.card.id, runner: job.runner.spec, hiveId, msg: `Error en integrador: ${err.message}` });
      releaseCards((job.cards || job.card.chain || [job.card]).map((c) => c.id), { onlyRunning: true });
      failedCards.add(job.card.id);
      stats.failed++;
      await keepAndClean(job.ws, job.card, "antes de un error al integrar", job.runner);
    };
    return verifyWorktree(job).then((ok) => {
      if (!ok) return;
      // En la cola ya no usa ningún modelo: libera su puesto de intérprete (su scope sigue reservado).
      const w = workers.get(job.card.id);
      if (w) { w.merging = true; w.stage = "en cola para integrar"; syncState(true); wakeLoop(); }
      mergeChain = mergeChain.then(() => integrateWorktree(job)).catch(onErr);
      return mergeChain;
    }, onErr);
  }

  // Prueba de --test con los puertos del intérprete. Varias corren a la vez en worktrees distintos; con
  // alone espera a que acaben las demás y no deja empezar otra, para repetir una que pudo chocar.
  const runningTests = new Set();
  let testGate = Promise.resolve();
  async function runTest({ card, ws }, { alone = false } = {}) {
    const start = () => {
      const w = workers.get(card.id);
      const run = { overlapped: runningTests.size > 0 };
      for (const o of runningTests) o.overlapped = true;
      runningTests.add(run);
      const env = w ? { PLANNER_PORT_BASE: String(w.portBase), PLANNER_SLOT: String(w.slot) } : {};
      run.done = execShell(testCmd, ws.cwd, { env, children: activeChildren }).then((res) => {
        runningTests.delete(run);
        return { ...res, overlapped: run.overlapped };
      });
      return run.done;
    };
    if (alone) {
      const res = testGate.then(async () => { await Promise.all([...runningTests].map((x) => x.done)); return start(); });
      testGate = res.catch(() => {});
      return res;
    }
    for (let gate = null; gate !== testGate;) { gate = testGate; await gate; }
    return start();
  }
  // Un fallo con otras pruebas en marcha puede ser un choque (misma base de datos, mismo puerto): se repite a solas.
  async function runTestSafe(job, op) {
    const { card, runner } = job;
    const once = async (opts, name) => {
      const t0 = Date.now();
      const res = await runTest(job, opts);
      logDebug({ src: "swarm", op: name, hiveId, card: card.id, runner: runner.spec, ok: res.ok, ms: Date.now() - t0, ...(res.ok ? {} : { error: res.out.slice(-200) }) });
      return res;
    };
    const first = await once({}, op);
    if (first.ok || !first.overlapped || first.timedOut || stopping) return first;
    log(`· [${card.id}] la prueba falló con otras en marcha; se repite a solas`);
    return once({ alone: true }, `${op}_alone`);
  }

  function integrationCtx({ card, runner, ws, cards = null }) {
    // Las tarjetas que entran en esta integración: la sola, o las del tramo hechas en el mismo worktree.
    const done = cards || card.chain || [card];
    const doneIds = done.map((c) => c.id);
    const where = ws.inPlace ? "la carpeta del proyecto" : ws.repos.map(repoLabel).join(", ");
    const branchName = `plan/${card.id}`;

    const backToReady = (extraNote) => updatePlan((S) => {
      for (const id of doneIds) {
        const c = S.cards.find((x) => x.id === id);
        if (!c) continue;
        delete c.lease; c.col = "listo";
        if (extraNote && id === card.id) c.notes = (c.notes ? c.notes + "\n" : "") + extraNote;
      }
    });
    const fail = async (kind, msg, note) => {
      appendBoard({ kind, card: card.id, runner: runner.spec, hiveId, msg });
      backToReady(note);
      failedCards.add(card.id);
      stats.failed++;
      await cleanupWorkspace(ws, false);
    };
    // Detenida por el usuario a media prueba: ni falla ni se integra; la rama queda para la próxima ejecución.
    const halted = async () => { backToReady(); await cleanupWorkspace(ws, false); };
    return { done, doneIds, where, branchName, fail, halted };
  }

  // Commit de la rama y prueba previa, fuera de la cola. Devuelve false si la tarjeta no debe integrarse.
  async function verifyWorktree(job) {
    const { card, runner, ws } = job;
    const { done, doneIds, branchName, fail, halted } = integrationCtx(job);
    const w = workers.get(card.id);
    if (w) { w.stage = testCmd ? "verificando" : "integrando"; syncState(true); }

    // Nunca incluir plan/data en el commit de la rama del trabajador
    for (const r of ws.repos) {
      await execGit(["add", "-A", "--", ".", ":!plan/data"], r.wtPath);
      const diff = await execGit(["diff", "--cached", "--quiet"], r.wtPath);
      if (!diff.ok) {
        const c0 = Date.now();
        const msg = done.length > 1 ? `plan(${doneIds.join(",")}): ${done.map((c) => c.title).join(" · ")}` : `plan(${card.id}): ${card.title}`;
        const cm = await execGit(["commit", "-m", msg], r.wtPath);
        logDebug({ src: "swarm", op: "commit", hiveId, card: card.id, runner: runner.spec, ok: cm.ok, ms: Date.now() - c0, ...(cm.ok ? {} : { error: cm.out }), ...(r.rel ? { meta: { repo: r.rel } } : {}) });
        if (!cm.ok) throw new Error(`commit falló${r.rel ? ` en ${r.rel}` : ""}: ${cm.out}`);
      }
    }

    // Verificación opcional antes de rebase
    if (testCmd) {
      const t1 = await runTestSafe(job, "test_pre");
      if (!t1.ok && stopping) { await halted(); return false; }
      if (!t1.ok) {
        await fail("error", `Falló verificación (${testCmd})${ws.inPlace ? "" : `; rama ${branchName} conservada`}`, `Error en verificación (${runner.spec}): ${t1.out.slice(-400)}`);
        return false;
      }
    }
    return true;
  }

  async function integrateWorktree(job) {
    const { card, runner, ws } = job;
    const { done, doneIds, where, branchName, fail, halted } = integrationCtx(job);
    const mergeStart = Date.now();
    const w = workers.get(card.id);
    if (w) { w.stage = "integrando"; syncState(true); }
    // Si la rama base no se movió desde que salió la tarjeta, el rebase no cambia nada y lo probado
    // antes es exactamente lo que se integra: la segunda prueba sobra.
    let baseMoved = false;

    // Rebase de cada repo sobre su rama base actual
    for (const r of ws.repos) {
      const anc = await execGit(["merge-base", "--is-ancestor", r.baseBranch, "HEAD"], r.wtPath);
      if (!anc.ok) baseMoved = true;
      const rb0 = Date.now();
      let rb = await execGit(["rebase", r.baseBranch], r.wtPath);
      logDebug({ src: "swarm", op: "rebase", hiveId, card: card.id, runner: runner.spec, ok: rb.ok, ms: Date.now() - rb0, ...(rb.ok ? {} : { error: "conflicto" }), ...(r.rel ? { meta: { repo: r.rel } } : {}) });
      if (rb.ok) continue;
      await execGit(["rebase", "--abort"], r.wtPath);
      // Intento único con un runner de tier alto para resolver el conflicto semántico
      const resolver = runners.pickRunner("alto", { hiveId });
      let resolved = false;
      if (resolver && !stopping) {
        appendBoard({ kind: "info", card: card.id, runner: resolver.spec, hiveId, msg: `Conflicto al integrar ${r.branch}${r.rel ? ` en ${r.rel}` : ""}; invocando ${resolver.spec} para resolver` });
        const mg = await execGit(["merge", "--no-commit", "--no-ff", r.baseBranch], r.wtPath);
        if (!mg.ok) {
          const logFile = path.join(LOGS_DIR, hiveId, `${card.id}-conflict.log`);
          const res = await spawnRunnerProcess({
            cliObj: resolver.cliObj,
            model: resolver.model,
            prompt: `Resuelve los conflictos de git en este worktree para la tarjeta #${card.id} (${card.title}) preservando ambos cambios. Luego deja los archivos limpios sin marcadores de conflicto. No hagas push ni cambies de rama.`,
            cwd: r.wtPath,
            logFile,
            timeoutMs: Math.min(timeoutMs, 10 * 60 * 1000),
            activeChildren,
            hiveId,
          });
          logDebug({ src: "swarm", op: "conflict_resolve", hiveId, card: card.id, runner: resolver.spec, tier: "alto", ok: res.ok, ms: res.durationMs });
          if (res.ok) {
            await execGit(["add", "-A", "--", ".", ":!plan/data"], r.wtPath);
            const cm = await execGit(["commit", "--no-edit"], r.wtPath);
            if (cm.ok) {
              rb = await execGit(["rebase", r.baseBranch], r.wtPath);
              resolved = rb.ok;
              if (!resolved) await execGit(["rebase", "--abort"], r.wtPath);
            }
          }
        }
      }
      if (!resolved) return fail("hold", `Conflicto de git al integrar ${r.branch}${r.rel ? ` en ${r.rel}` : ""}. Rama conservada para revisión.`);
    }

    // Re-test tras rebase si aplica
    if (testCmd && ws.repos.length && !baseMoved) logDebug({ src: "swarm", op: "test_post_skip", hiveId, card: card.id, runner: runner.spec, ok: true, ms: 0 });
    if (testCmd && ws.repos.length && baseMoved) {
      const t2 = await runTestSafe(job, "test_post");
      if (!t2.ok && stopping) return halted();
      if (!t2.ok) return fail("hold", `Tests fallaron tras rebase en ${branchName}. Rama conservada.`);
    }

    // Fast-forward en la rama base de cada repo (Single Writer!)
    for (const r of ws.repos) {
      const ahead = await execGit(["rev-list", "--count", `${r.baseBranch}..${r.branch}`], r.root);
      if (!(+ahead.stdout > 0)) continue;
      const mg = await execGit(["merge", "--ff-only", r.branch], r.root);
      if (!mg.ok) {
        logDebug({ src: "swarm", op: "merge", hiveId, card: card.id, runner: runner.spec, ok: false, ms: Date.now() - mergeStart, error: mg.out });
        return fail("hold", `No se pudo integrar ${r.branch} en ${repoLabel(r)}: ${mg.out}`);
      }
      stats.merges++;
    }

    await cleanupWorkspace(ws, true);
    // Solo pasa a Hecho si el intérprete marcó todos los pasos. Si faltan, el código queda integrado
    // pero la tarjeta se pausa y el compositor decide (marcarlos, crear otra tarjeta o darla por hecha).
    // En un tramo cada tarjeta se juzga por su checklist; una que el intérprete ni empezó vuelve a Listo sin pausa.
    const results = [];
    updatePlan((S) => {
      const doneCol = (S.columns[S.columns.length - 1] || {}).id || "hecho";
      for (const id of doneIds) {
        const c = S.cards.find((x) => x.id === id);
        if (!c) continue;
        delete c.lease;
        const steps = (c.checklist || []).map((x, i) => ({ ...x, n: i + 1 }));
        const pending = steps.filter((x) => !x.done);
        const untouched = done.length > 1 && id !== card.id && steps.length > 0 && pending.length === steps.length;
        if (c.col !== "definir") c.col = pending.length ? "listo" : doneCol;
        results.push({ id, title: c.title, pending, untouched });
        if (untouched) continue;
        const via = done.length > 1 ? `, tramo ${doneIds.join(" → ")}` : "";
        const tag = ws.inPlace ? `Hecho por ${runner.spec} en la carpeta del proyecto (sin commit${via})` : `Integrado por ${runner.spec} (${branchName}${ws.repos[0]?.rel ? ` en ${ws.repos.map((r) => r.rel).join(", ")}` : ""}${via})`;
        if (!(c.notes || "").includes(tag)) c.notes = (c.notes ? c.notes + "\n" : "") + tag;
      }
    });
    const verb = ws.inPlace ? "Terminada en" : "Integrada en";
    const faltan = (n) => (n === 1 ? "falta 1 paso" : `faltan ${n} pasos`);
    for (const { id, title, pending, untouched } of results) {
      if (untouched) {
        const again = untouchedCards.has(id);
        untouchedCards.add(id);
        if (again) failedCards.add(id);
        appendBoard({ kind: again ? "error" : "info", card: id, runner: runner.spec, hiveId, msg: again ? `Otra vez sin empezar en un tramo; queda en Listo y no se relanza en esta ejecución` : `Sin empezar en el tramo de #${card.id}; vuelve a Listo y se relanza` });
        log(`· [${id}] sin empezar en el tramo; ${again ? "no se relanza" : "vuelve a Listo"}`);
        continue;
      }
      stats.completed++;
      logDebug({ src: "swarm", op: "merge", hiveId, card: id, runner: runner.spec, tier: card.tier || "medio", ok: true, ms: Date.now() - mergeStart, meta: { pendingSteps: pending.length, inPlace: ws.inPlace, repos: ws.repos.map((r) => r.rel || "."), ...(done.length > 1 ? { tramo: doneIds } : {}) } });
      appendBoard({ kind: "merge", card: id, runner: runner.spec, hiveId, msg: `${verb} ${where} (${title})${done.length > 1 ? ` · tramo ${doneIds.join(" → ")}` : ""}${pending.length ? ` · ${faltan(pending.length)}` : ""}` });
      if (pending.length) {
        appendBoard({ kind: "hold", card: id, runner: runner.spec, agent: "interprete", hiveId,
          msg: `${verb} ${where}, pero faltan pasos sin marcar: ${pending.map((x) => `${x.n}. ${x.t}`).join(" · ")}. Revisa sus notas: márcalos con check si ya se cumplen, crea una tarjeta para lo que falte, o pásala a hecho; luego unhold.` });
        log(`✓ [${id}] ${ws.inPlace ? "terminada" : "integrada"} por ${runner.spec} · en pausa: ${faltan(pending.length)}`);
      } else {
        log(`✓ [${id}] ${ws.inPlace ? "terminada" : "integrada"} por ${runner.spec}`);
      }
    }
  }

  // Devuelve a Listo las tarjetas del intérprete que no terminó (todas las de su tramo).
  const releaseCards = (ids, { onlyRunning = false } = {}) => updatePlan((S) => {
    for (const id of ids) {
      const c = S.cards.find((x) => x.id === id);
      if (!c) continue;
      delete c.lease;
      if (!onlyRunning || c.col === "curso") c.col = "listo";
    }
  });

  // Guarda en un commit el avance del worktree para que otro agente lo continúe. Devuelve si la rama trae algo.
  const commitProgress = async (ws, card, why, runner) => {
    let had = ws.inPlace; // en la carpeta del proyecto el avance ya queda en los archivos: no hay rama que guardar
    for (const r of ws.repos) {
      if (await saveWip(r.wtPath, `wip(${card.id}): avance parcial ${why} (${runner.spec})`)) { had = true; continue; }
      const ahead = await execGit(["rev-list", "--count", `${r.baseBranch}..${r.branch}`], r.root);
      if (+ahead.stdout > 0) had = true;
    }
    return had;
  };
  // Cierra el worktree dejando el avance en su rama. Si no se pudo guardar, el worktree se queda como está y
  // se recupera al relanzar la tarjeta.
  const keepAndClean = async (ws, card, why, runner) => {
    if (!ws) return false;
    try {
      const kept = await commitProgress(ws, card, why, runner);
      await cleanupWorkspace(ws, !kept);
      return kept;
    } catch (err) {
      appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: `${err.message}. El worktree se conserva y se recupera al relanzar la tarjeta.` });
      return true;
    }
  };

  // Hora de corte, para que la CLI avise al intérprete cuando le queda poco.
  const setLimit = (ids, at) => updatePlan((S) => {
    for (const id of ids) {
      const c = S.cards.find((x) => x.id === id);
      if (c?.lease) c.lease.limitAt = new Date(at).toISOString();
    }
  });

  async function runCardWorker(card, runner) {
    const chain = card.chain || [card];
    const ids = chain.map((c) => c.id);
    const tried = triedByCard.get(card.id) || new Set();
    tried.add(runner.spec);
    triedByCard.set(card.id, tried);

    const handoff = handoffByCard.get(card.id) || null;
    // Puesto del intérprete: decide su rango de puertos para que los que corren a la vez no choquen.
    const usedSlots = new Set([...workers.values()].map((w) => w.slot));
    let slot = 0;
    while (usedSlots.has(slot)) slot++;
    const portBase = PORT_START + slot * 100;
    workers.set(card.id, {
      slot,
      portBase,
      cardId: card.id,
      title: chain.length > 1 ? `${card.title} (+ ${ids.slice(1).map((i) => "#" + i).join(" ")})` : card.title,
      ...(chain.length > 1 ? { chain: ids } : {}),
      tier: card.tier || "medio",
      effort: card.effort || "",
      runner: runner.spec,
      branch: `plan/${card.id}`,
      startedAt: new Date().toISOString(),
      stage: handoff ? "relevo" : "ejecutando",
      scope: card.scope || [],
    });
    syncState(true);

    let ws = null;
    const branch = `plan/${card.id}`;
    // Un tramo suma el tiempo de cada tarjeta: las hace seguidas.
    const cardTimeout = chain.reduce((n, c) => n + cardTimeoutMs(c, timeoutMs), 0);
    try {
      updatePlan((S) => {
        for (const id of ids) {
          const c = S.cards.find((x) => x.id === id);
          if (!c) continue;
          c.col = "curso";
          c.lease = { runner: runner.spec, ...(card.effort ? { effort: card.effort } : {}), ...(id !== card.id ? { tramo: card.id } : {}), startedAt: new Date().toISOString(), ttlMs: cardTimeout + 5 * 60 * 1000 };
        }
      });

      const wt0 = Date.now();
      ws = await prepareWorkspace(project, card, { reuse: Boolean(handoff?.hadChanges) });
      logDebug({ src: "swarm", op: "worktree_create", hiveId, card: card.id, runner: runner.spec, ok: true, ms: Date.now() - wt0, meta: { reused: ws.reused, inPlace: ws.inPlace, repos: ws.repos.map((r) => r.rel || ".") } });

      // Detenida mientras se preparaba el worktree: no arranca el intérprete.
      if (stopping) {
        releaseCards(ids, { onlyRunning: true });
        await keepAndClean(ws, card, "al detener", runner);
        return;
      }

      const { plan } = readPlan();
      const prompt = buildWorkerPrompt({
        card,
        plan,
        repoRoot,
        boardEntries: readBoard({ limit: 40, hiveId }),
        testCmd,
        handoff,
        portBase,
        ws,
        limitMs: cardTimeout,
      });
      const logFile = path.join(LOGS_DIR, hiveId, `${card.id}.log`);
      const via = runner.preferred ? ", elegido por el compositor" : runner.sameModel ? ", mismo modelo por otra cuenta" : "";
      if (chain.length > 1) appendBoard({ kind: "info", card: card.id, runner: runner.spec, hiveId, msg: `Tramo ${ids.join(" → ")}: cada una solo espera a la anterior, así que las hace un solo intérprete seguidas y se integran juntas` });
      log(`→ [${ids.join("→")}] ${handoff ? "relevo" : chain.length > 1 ? "tramo lanzado" : "lanzada"} en ${runner.spec}${card.effort ? ` (raz. ${card.effort})` : ""} (${ws.inPlace ? "en la carpeta del proyecto, sin repo que aislar" : `worktree ${branch}${ws.repos[0]?.rel ? " en " + ws.repos.map((r) => r.rel).join(", ") : ""}`}${ws.reused ? ", avance conservado" : ""}${via})`);
      // Prórroga única: si al llegar al límite el intérprete sigue avanzando (salida, pasos marcados, notas o
      // archivos cambiados en los últimos 5 min), recibe la mitad del tiempo más en vez de cortarlo.
      const progressSig = () => {
        const cards = readPlan().plan.cards;
        return ids.map((id) => { const c = cards.find((x) => x.id === id); return c ? `${(c.checklist || []).filter((x) => x.done).length}:${(c.notes || "").length}` : ""; }).join("|");
      };
      let lastSig = progressSig(), lastSigAt = 0, extended = false; // solo cuentan cambios reales
      let lastTree = await worktreeSig(ws), treeBusy = false;
      const sigTimer = setInterval(async () => {
        try { const sig = progressSig(); if (sig !== lastSig) { lastSig = sig; lastSigAt = Date.now(); } } catch {}
        if (treeBusy) return;
        treeBusy = true;
        try { const t = await worktreeSig(ws); if (t !== null && t !== lastTree) { lastTree = t; lastSigAt = Date.now(); } } catch {}
        treeBusy = false;
      }, Math.min(60_000, Math.round(cardTimeout / 6)));
      const notesLen = new Map(plan.cards.filter((c) => ids.includes(c.id)).map((c) => [c.id, (c.notes || "").length]));
      setLimit(ids, Date.now() + cardTimeout);
      const extend = ({ idleMs }) => {
        if (extended || stopping) return 0;
        try { const sig = progressSig(); if (sig !== lastSig) { lastSig = sig; lastSigAt = Date.now(); } } catch {}
        const recent = 5 * 60 * 1000;
        if (idleMs > recent && Date.now() - lastSigAt > recent) return 0;
        extended = true;
        const extra = Math.round(cardTimeout / 2);
        updatePlan((S) => {
          for (const id of ids) {
            const c = S.cards.find((x) => x.id === id);
            if (c?.lease) c.lease.ttlMs = (c.lease.ttlMs || cardTimeout) + extra;
          }
        });
        setLimit(ids, Date.now() + extra);
        appendBoard({ kind: "info", card: card.id, runner: runner.spec, hiveId, msg: `Llegó al tiempo límite (${Math.round(cardTimeout / 60000)} min) pero sigue avanzando: +${Math.round(extra / 60000)} min, una sola vez` });
        log(`⏱ [${card.id}] sigue avanzando al llegar al límite; +${Math.round(extra / 60000)} min`);
        return extra;
      };
      const res = await spawnRunnerProcess({
        cliObj: runner.cliObj,
        model: runner.model,
        effort: card.effort || "",
        prompt,
        cwd: ws.cwd,
        logFile,
        timeoutMs: cardTimeout,
        activeChildren,
        hiveId,
        cardId: card.id,
        slot,
        portBase,
        extend,
      }).finally(() => clearInterval(sigTimer));

      const isQuota = !res.ok && runners.isQuotaError(res.tail, res.code);
      logDebug({
        src: "swarm",
        op: "worker_run",
        hiveId,
        card: card.id,
        runner: runner.spec,
        tier: card.tier || "medio",
        ok: res.ok,
        ms: res.durationMs,
        ...(res.ok ? {} : { error: res.timedOut ? "timeout" : isQuota ? "quota" : `exit ${res.code}` }),
        meta: { code: res.code, timedOut: res.timedOut, quota: isQuota, ...(card.effort ? { effort: card.effort } : {}), ...(handoff ? { handoffFrom: handoff.prevRunner } : {}) },
      });
      runners.markRunResult(runner.spec, { ok: res.ok, durationMs: res.durationMs });

      if (stopping) {
        const kept = await keepAndClean(ws, card, "al detener", runner);
        if (kept && !ws.inPlace) log(`■ [${card.id}] detenida; avance conservado en ${branch}`);
        return;
      }

      // ¿El trabajador levantó un HOLD o movió la tarjeta a Por definir?
      const holdsNow = activeHolds(null, { hiveId });
      const latestCards = readPlan().plan.cards;
      const stopAt = ids.findIndex((id) => holdsNow.some((h) => h.card === id) || latestCards.find((x) => x.id === id)?.col === "definir");
      if (stopAt === 0) {
        // Lo avanzado queda en su rama: al quitar la pausa se sigue desde ahí, también en otra ejecución.
        const kept = await keepAndClean(ws, card, "antes de la pausa", runner);
        handoffByCard.delete(card.id);
        tried.delete(runner.spec); // pausar no es fallar: puede retomarla el mismo modelo
        releaseCards(ids, { onlyRunning: true });
        log(`⏸ [${card.id}] pausada por HOLD/Por definir${kept && !ws.inPlace ? `; avance conservado en ${branch}` : ""}`);
        return;
      }
      // En un tramo, si se pausa una tarjeta posterior, lo terminado antes se integra y el resto vuelve a Listo.
      if (stopAt > 0) {
        releaseCards(ids.slice(stopAt), { onlyRunning: true });
        log(`⏸ [${ids[stopAt]}] pausada por HOLD/Por definir; se integra lo hecho en ${ids.slice(0, stopAt).join(", ")}`);
        handoffByCard.delete(card.id);
        await enqueueMerge({ card, runner, ws, cards: chain.slice(0, stopAt) });
        return;
      }

      // ¿Se quedó sin tokens / cuota a mitad de la tarea?
      // Conserva el avance parcial del worktree y cede la tarjeta a otro CLI del MISMO tier.
      const saveProgress = async (reason) => {
        const hadChanges = await commitProgress(ws, card, "antes de relevo", runner);
        if (!hadChanges) await cleanupWorkspace(ws, true);
        handoffByCard.set(card.id, { prevRunner: runner.spec, hadChanges, reason });
        return hadChanges;
      };

      if (!res.ok && isQuota) {
        const cd = runners.markCooldown(runner.spec, { output: res.tail, reason: "quota" });
        await runners.refreshQuotas({ force: true }).then(checkQuotaCrossings).catch(() => {});
        const exClis = exhaustedClisByCard.get(card.id) || new Set();
        exClis.add(runner.cli);
        exhaustedClisByCard.set(card.id, exClis);
        const hadChanges = await saveProgress("quota");

        appendBoard({
          kind: "quota",
          card: card.id,
          runner: runner.spec,
          hiveId,
          msg: `Sin cuota (cooldown ${cd.minutes} min). Cediendo al siguiente CLI del tier ${card.tier || "medio"}${hadChanges ? " conservando avance parcial" : ""}.`,
        });
        releaseCards(ids);
        stats.retried++;
        stats.handoffs++;
        log(`↻ [${card.id}] ${runner.spec} sin cuota (${cd.minutes}m); cediendo al siguiente CLI del tier ${card.tier || "medio"}${hadChanges ? " (avance conservado)" : ""}`);
        return;
      }

      // Relevo pedido por el propio intérprete antes del corte: se sigue igual que si hubiera llegado al límite.
      const askedRelay = res.ok && latestCards.some((c) => ids.includes(c.id)
        && (!c.checklist?.length || c.checklist.some((x) => !x.done))
        && /^Relevo:/m.test((c.notes || "").slice(notesLen.get(c.id) || 0).trimStart()));
      if (askedRelay) {
        const hadChanges = await saveProgress("timeout");
        const alt = tried.size < 3 && runners.pickRunner(card.tier || "medio", { exclude: [...tried], minQuotaPct, allowFallbackTier: true, hiveId, prefer: card.models || [], long: isLongCard(card) });
        // Sin más modelos que probar, su avance queda en la rama y el compositor decide.
        if (!alt) { failedCards.add(card.id); stats.failed++; if (hadChanges) await cleanupWorkspace(ws, false); }
        else { stats.retried++; stats.handoffs++; }
        releaseCards(ids);
        appendBoard({ kind: alt ? "info" : "error", card: card.id, runner: runner.spec, hiveId, msg: alt ? "Cerró antes del límite y dejó un relevo en las notas; sigue otro modelo con su avance" : `Dejó un relevo en las notas y no quedan modelos que probar.${ws.inPlace ? "" : ` El avance queda en la rama ${branch}.`} Divide la tarjeta o súbele el límite (node plan/cli.js set ${card.id} minutos <N>).` });
        log(`${alt ? "↻" : "✗"} [${card.id}] ${runner.spec} pidió relevo; ${alt ? "sigue otro modelo" : "no quedan modelos que probar"}`);
        return;
      }

      // Tiempo límite: conserva lo hecho y lo pasa a otro modelo (prefiere otro CLI) en vez de empezar de cero.
      if (!res.ok && res.timedOut) {
        const mins = Math.round(res.durationMs / 60000);
        const hadChanges = await saveProgress("timeout");
        const alt = tried.size < 3 && runners.pickRunner(card.tier || "medio", { exclude: [...tried], excludeClis: [runner.cli], minQuotaPct, allowFallbackTier: true, hiveId, prefer: card.models || [], long: isLongCard(card), sameModelAs: runner.spec });
        releaseCards(ids);
        if (alt) {
          appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: `Tiempo límite (${mins} min). ${hadChanges ? "Avance conservado; " : ""}sigue otro modelo. Si la tarjeta tarda por naturaleza (deploys, migraciones, esperas), súbele el límite: node plan/cli.js set ${card.id} minutos <N>. Log: ${path.relative(repoRoot, logFile)}` });
          stats.retried++;
          stats.handoffs++;
          log(`↻ [${card.id}] ${runner.spec} llegó al tiempo límite (${mins}m); ${hadChanges ? "avance conservado, " : ""}sigue otro modelo`);
        } else {
          appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: `Tiempo límite (${mins} min) y sin más modelos que probar.${hadChanges ? ` ${ws.inPlace ? " El avance queda en los archivos." : ` El avance queda en la rama plan/${card.id}.`}` : ""} Divide la tarjeta en pasos más cortos o súbele el límite (node plan/cli.js set ${card.id} minutos <N>).` });
          if (hadChanges) await cleanupWorkspace(ws, false);
          failedCards.add(card.id);
          stats.failed++;
          log(`✗ [${card.id}] tiempo límite en ${runner.spec} (${mins}m)`);
        }
        return;
      }

      // Otro fallo
      if (!res.ok) {
        const why = `exit ${res.code}`;
        const hadChanges = await saveProgress("error");
        const saved = hadChanges && !ws.inPlace;
        appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: `Falló (${why}).${saved ? ` Avance conservado en la rama ${branch}.` : ""} Log: ${path.relative(repoRoot, logFile)}` });
        releaseCards(ids);
        const alt = runners.pickRunner(card.tier || "medio", { exclude: [...tried], minQuotaPct, allowFallbackTier: true, hiveId, prefer: card.models || [], long: isLongCard(card) });
        if (alt && tried.size < 2) {
          stats.retried++;
          log(`↻ [${card.id}] falló en ${runner.spec} (${why}); reintentando con ${alt.spec}${saved ? " (avance conservado)" : ""}`);
        } else {
          if (hadChanges) await cleanupWorkspace(ws, false);
          failedCards.add(card.id);
          stats.failed++;
          log(`✗ [${card.id}] falló en ${runner.spec} (${why})`);
        }
        return;
      }

      // Éxito: pasa a la cola Single-Writer de integración
      handoffByCard.delete(card.id);
      await enqueueMerge({ card, runner, ws });
    } catch (err) {
      appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: err.message });
      releaseCards(ids, { onlyRunning: true });
      await keepAndClean(ws, card, "antes de un error", runner);
      failedCards.add(card.id);
      stats.failed++;
    } finally {
      workers.delete(card.id);
      syncState(true);
    }
  }

  // 5. Bucle principal de olas
  let wakeLoop = () => {}; // despierta el bucle cuando se libera un puesto sin que termine ninguna tarjeta
  const runningPromises = new Set();
  const noRunnerPosted = new Set(); // tarjetas ya avisadas en el muro por falta de runner
  try {
    while (!stopping) {
      releaseExpiredLeases(timeoutMs, hiveId);
      const board = readBoard({ limit: 0, hiveId });
      let holds = activeHolds(board);
      const freed = freedWaits(readPlan().plan, holds, board, [...workers.values()].flatMap((w) => w.chain || [w.cardId]));
      if (freed.length) {
        // El archivo que esperaba pasa a su scope: así nadie más lo toma mientras la tarjeta sigue.
        updatePlan((S) => {
          for (const h of freed) {
            const c = S.cards.find((x) => x.id === h.card);
            c.scope = [...new Set([...(c.scope || []), ...h.wait.paths])];
            c.notes = (c.notes ? c.notes + "\n" : "") + `Scope ampliado: ${h.wait.paths.join(", ")} (lo tenía ${h.wait.cards.join(", ")} y ya está libre; la pausa se levantó sola)`;
          }
        });
        for (const h of freed) {
          appendBoard({ kind: "unhold", card: h.card, agent: "swarm", hiveId, msg: `${h.wait.paths.join(", ")} ya está libre: se reanuda sola` });
          log(`▶ [${h.card}] se reanuda: ${h.wait.paths.join(", ")} ya está libre`);
        }
        holds = holds.filter((h) => !freed.includes(h));
      }
      const { plan } = readPlan();
      // Lo que corre ocupa el scope de todo su tramo, no solo el de la tarjeta que lo encabeza.
      // Se suma lo que haya pedido después con «ampliar». Sin scope es exclusiva y sigue siéndolo.
      const inFlightCards = [...workers.values()].map((w) => {
        const ids = w.chain || [w.cardId];
        const scope = w.scope?.length ? [...new Set([...w.scope, ...plan.cards.filter((c) => ids.includes(c.id)).flatMap((c) => c.scope || [])])] : [];
        return { id: w.cardId, scope };
      });
      const ready = findReadyCards(plan, { planFilter, cardFilter, inFlightCards, holds, allowUnscoped, failedCards });

      let launched = 0;
      const inFlight = {};
      // Las que esperan en la cola de integración no cuentan: no ocupan ningún CLI.
      const running = () => [...workers.values()].filter((w) => !w.merging);
      for (const w of running()) inFlight[w.runner] = (inFlight[w.runner] || 0) + 1;
      for (const c of ready) {
        if (running().length >= maxParallel) break;
        const tier = c.tier || "medio";
        const exclude = [...(triedByCard.get(c.id) || [])];
        const excludeClis = [...(exhaustedClisByCard.get(c.id) || [])];
        const pick = runners.pickRunner(tier, { exclude, excludeClis, inFlight, minQuotaPct, allowFallbackTier: true, hiveId, prefer: c.models || [], long: isLongCard(c), sameModelAs: handoffByCard.get(c.id)?.prevRunner || "" });
        if (!pick) {
          if (!noRunnerPosted.has(c.id)) {
            noRunnerPosted.add(c.id);
            appendBoard({ kind: "quota", card: c.id, hiveId, msg: `Sin runners con cuota suficiente en el tier "${tier}" ni en los superiores (en cooldown o < ${minQuotaPct ?? rData.minQuotaPct}%)` });
          }
          continue;
        }
        noRunnerPosted.delete(c.id);
        inFlight[pick.spec] = (inFlight[pick.spec] || 0) + 1;
        launched++;
        const p = runCardWorker(c, pick).finally(() => runningPromises.delete(p));
        runningPromises.add(p);
      }

      if (runningPromises.size === 0) {
        if (launched === 0) break;
      } else {
        // Despierta también cada 15 s: el compositor puede liberar pausas o dejar tarjetas listas
        // mientras otros intérpretes siguen trabajando.
        let tick;
        await Promise.race([...runningPromises, new Promise((r) => { tick = setTimeout(r, 15000); wakeLoop = r; })]);
        clearTimeout(tick);
      }
    }
    await Promise.allSettled([...runningPromises]);
    await mergeChain;
  } finally {
    if (quotaTimer) clearInterval(quotaTimer);
    process.removeListener("SIGINT", onStop);
    process.removeListener("SIGTERM", onStop);
    syncState(false);
    logDebug({ src: "swarm", op: "swarm_total", hiveId, ok: stats.failed === 0, ms: Date.now() - Date.parse(startedAt), meta: { ...stats, maxParallel, baseBranch } });
    appendBoard({ kind: "info", agent: "swarm", hiveId, msg: `Orquestación finalizada (${stats.completed} completadas, ${stats.merges} integradas, ${stats.failed} fallidas, ${stats.retried} reintentos)` });
  }

  log(`\nOrquestación terminada · ${stats.completed} completadas · ${stats.merges} integradas · ${stats.failed} fallidas · ${stats.retried} reintentos`);
  return { ok: stats.failed === 0, stats };
}

async function runCli(argv = process.argv.slice(2)) {
  const args = [...argv];
  const flag = (name) => { const i = args.indexOf("--" + name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
  const has = (name) => { const i = args.indexOf("--" + name); if (i < 0) return false; args.splice(i, 1); return true; };

  if (has("help") || has("h")) {
    console.log(
      "Uso: node plan/swarm.js [--grupo <id>] [--plan <id>] [--max <n>] [--timeout <min>] [--min-quota <pct>] [--test \"<cmd>\"] [--card <cN>] [--allow-unscoped] [--refresh-quota] [--skip-quota] [--dry-run]"
    );
    return;
  }

  const minQ = flag("min-quota");
  const res = await runSwarm({
    hiveId: flag("grupo") || "",
    plan: flag("plan") || "",
    maxParallel: +(flag("max") || 3),
    timeoutMin: +(flag("timeout") || 15),
    minQuotaPct: minQ != null ? +minQ : null,
    testCmd: flag("test") || "",
    card: flag("card") || "",
    allowUnscoped: has("allow-unscoped"),
    refreshQuota: has("refresh-quota"),
    skipQuota: has("skip-quota"),
    dryRun: has("dry-run"),
  });
  if (!res.ok) process.exit(1);
}

if (require.main === module) {
  runCli().catch((e) => { console.error("✗ " + e.message); process.exit(1); });
}

module.exports = { runSwarm, runCli, findReadyCards, buildWorkerPrompt, provisionDeps, usefulParallel, freedWaits };
