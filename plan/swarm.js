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

function execShell(cmd, cwd, timeoutMs = 180_000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const keep = (d) => { out = (out + String(d)).slice(-16384); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; try { child.kill("SIGTERM"); } catch {} }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ ok: !timedOut && code === 0, code: code ?? 1, timedOut, out });
    });
    child.on("error", (err) => {
      clearTimeout(t);
      resolve({ ok: false, code: 1, timedOut: false, out: out + "\n" + err.message });
    });
  });
}

// El tiempo límite crece con lo que pide la tarjeta: nivel alto y razonamiento alto o max tardan más.
const TIMEOUT_FACTOR = { tier: { alto: 1.5, medio: 1, bajo: 1 }, effort: { bajo: 1, medio: 1, alto: 1.5, max: 2 } };
// Tarjetas que suelen tardar: piden más margen de cuota para no cortarse a la mitad.
const isLongCard = (card) => card.tier === "alto" || ["alto", "max"].includes(card.effort);
function cardTimeoutMs(card, baseMs) {
  const f = (TIMEOUT_FACTOR.tier[card.tier || "medio"] || 1) * (TIMEOUT_FACTOR.effort[card.effort || "medio"] || 1);
  return Math.round(baseMs * Math.min(3, f));
}

// Cada intérprete recibe 100 puertos propios desde aquí (PLANNER_PORT_START para cambiarlo).
const PORT_START = Number(process.env.PLANNER_PORT_START) || 21000;

function buildWorkerPrompt({ card, plan, repoRoot, boardEntries, testCmd, handoff = null, portBase = 0 }) {
  const cliPath = path.join(repoRoot, "plan", "cli.js");
  const lines = [
    `Ejecuta la tarjeta #${card.id}: ${card.title}`,
    `Nivel: ${card.tier || "medio"}${card.effort ? ` · Razonamiento: ${card.effort}` : ""} · Prioridad: ${card.priority || "media"}`,
    card.scope?.length ? `Scope exclusivo (Single Owner, no modifiques archivos fuera de estas rutas): ${card.scope.join(", ")}` : "Scope: exclusivo (sin solape paralelo).",
  ];
  if (handoff) {
    lines.push(
      handoff.reason === "timeout" ? "\n## Relevo por tiempo límite" : "\n## Relevo por cuota (handoff en caliente)",
      handoff.reason === "timeout"
        ? `El agente anterior (${handoff.prevRunner}) llegó al tiempo límite sin terminar esta tarjeta. Ve directo a lo que falta y no repitas exploración ya hecha.`
        : `El agente anterior (${handoff.prevRunner}) se quedó sin tokens/cuota a mitad de esta tarjeta.`,
      handoff.hadChanges
        ? "Tu worktree CONSERVA el avance parcial del agente anterior. Antes de reescribir nada, revisa `git status`, `git log -n 3` y `git diff`, conserva lo útil y completa los pasos pendientes del checklist."
        : "El agente anterior falló antes de dejar cambios; ejecuta la tarjeta desde el estado actual del worktree.",
    );
  }
  if (card.notes) lines.push(`\n## Notas de la tarjeta\n${card.notes}`);
  if (card.checklist?.length) {
    lines.push("\n## Checklist");
    card.checklist.forEach((s, i) => lines.push(`${i + 1}. [${s.done ? "x" : " "}] ${s.t}`));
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
    `- Trabajas en un git worktree aislado en la rama plan/${card.id}. NO hagas git merge ni cambies de rama.`,
    `- Marca cada paso del checklist en cuanto lo termines: node "${cliPath}" check ${card.id} <n> (por número). Antes de terminar, ejecuta node "${cliPath}" ver ${card.id} y confirma que todo lo hecho está marcado: la tarjeta solo pasa a Hecho con todos los pasos marcados.`,
    `- Si un paso no puedes hacerlo (por ejemplo, una revisión visual sin navegador), no lo marques: deja node "${cliPath}" nota ${card.id} "Paso <n> pendiente: <motivo>" y sigue con el resto.`,
    `- Para publicar contratos o hallazgos: node "${cliPath}" post contract "…" --tarjeta ${card.id}`,
    `- Si algo bloquea la tarea o falta una decisión del usuario, NO improvises: ejecuta node "${cliPath}" hold ${card.id} "Falta: <contrato, función o archivo exacto> · Dónde: <ruta> · Para: <qué necesitas hacer con ello>" y detente. Sé concreto: el compositor junta las pausas con la misma causa y las resuelve de una vez.`,
    "- Antes de pausar, comprueba que lo que falta no está ya en el tablero como contrato o hallazgo de otra tarjeta.",
    portBase ? `- Otros intérpretes trabajan a la vez en esta máquina. Si levantas servicios para probar (servidor, base de datos, front…), usa SOLO puertos de tu rango ${portBase}–${portBase + 99} (variable de entorno PLANNER_PORT_BASE=${portBase}), nunca los puertos por defecto del proyecto; si el proyecto no deja elegir puerto, pásale el tuyo por variable de entorno o argumento. Apágalos al terminar.` : "",
    testCmd ? `- Antes de terminar, verifica tu trabajo ejecutando: ${testCmd}` : "- Verifica tu cambio antes de terminar.",
    "- NO modifiques ni hagas commit de plan/data/plan.json a mano (usa la CLI de arriba).",
  );
  return lines.join("\n");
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

  // Selección sin solape de scope (Single Owner) frente a tarjetas en curso y entre candidatas
  const selected = [];
  const activeScopes = inFlightCards.map((c) => c.scope || []);
  for (const c of candidates) {
    const sc = c.scope || [];
    if (activeScopes.some((other) => scopesOverlap(sc, other, { allowUnscoped }))) continue;
    selected.push(c);
    activeScopes.push(sc);
  }
  return selected;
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
  await cleanupWorktree(repoRoot, wtPath, branch, true);
  const res = await execGit(["worktree", "add", "-b", branch, wtPath, "HEAD"], repoRoot);
  if (!res.ok) throw new Error(`No se pudo crear worktree ${branch}: ${res.out}`);
  return { wtPath, branch, reused: false };
}

function spawnRunnerProcess({ cliObj, model, effort = "", prompt, cwd, logFile, timeoutMs, activeChildren, hiveId = "", cardId = "", slot = 0, portBase = 0 }) {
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
    const onData = (chunk) => {
      const s = String(chunk);
      logStream.write(s);
      tail = (tail + s).slice(-12000);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 4000);
    }, timeoutMs);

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

  // 1. Verificar repositorio Git
  const top = await execGit(["rev-parse", "--show-toplevel"], process.cwd());
  if (!top.ok) throw new Error("La orquestación requiere un repositorio Git (no se encontró .git).");
  const repoRoot = top.stdout;
  const br = await execGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  const baseBranch = br.ok ? br.stdout : "main";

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
    const holds = activeHolds(null, { hiveId });
    const ready = findReadyCards(plan, { planFilter, cardFilter, inFlightCards: [], holds, allowUnscoped });
    log(`# Dry-run orquestación${hiveId ? " (" + hiveId + ")" : ""} · rama base: ${baseBranch} · paralelo máx: ${maxParallel} · cuota mín: ${minQuotaPct ?? rData.minQuotaPct}%`);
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
      log(`  - [${c.id}] ${c.title} · tier ${tier}${efStr} → ${pick ? pick.spec + scStr + qStr + why : "SIN RUNNER CON CUOTA EN TIER " + tier + " NI SUPERIORES"} · scope: ${(c.scope || []).join(", ") || "exclusivo"}`);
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
      for (const cid of workers.keys()) {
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

  appendBoard({ kind: "info", agent: "swarm", hiveId, msg: `Orquestación iniciada (máx ${maxParallel} en paralelo, rama ${baseBranch}${planFilter ? ", plan " + planFilter : ""})` });

  // Cola Single-Writer para integrar ramas a la rama base una por una
  function enqueueMerge(job) {
    mergeChain = mergeChain.then(() => integrateWorktree(job)).catch((err) => {
      appendBoard({ kind: "error", card: job.card.id, runner: job.runner.spec, hiveId, msg: `Error en integrador: ${err.message}` });
    });
    return mergeChain;
  }

  async function integrateWorktree({ card, runner, wtPath, branch }) {
    const mergeStart = Date.now();
    const w = workers.get(card.id);
    if (w) { w.stage = "integrando"; syncState(true); }

    // Nunca incluir plan/data en el commit de la rama del trabajador
    await execGit(["add", "-A", "--", ".", ":!plan/data"], wtPath);
    const diff = await execGit(["diff", "--cached", "--quiet"], wtPath);
    if (!diff.ok) {
      const c0 = Date.now();
      const cm = await execGit(["commit", "-m", `plan(${card.id}): ${card.title}`], wtPath);
      logDebug({ src: "swarm", op: "commit", hiveId, card: card.id, runner: runner.spec, ok: cm.ok, ms: Date.now() - c0, ...(cm.ok ? {} : { error: cm.out }) });
      if (!cm.ok) throw new Error(`commit falló: ${cm.out}`);
    }

    // Verificación opcional antes de rebase
    if (testCmd) {
      const t0 = Date.now();
      const t1 = await execShell(testCmd, wtPath);
      logDebug({ src: "swarm", op: "test_pre", hiveId, card: card.id, runner: runner.spec, ok: t1.ok, ms: Date.now() - t0, ...(t1.ok ? {} : { error: t1.out.slice(-200) }) });
      if (!t1.ok) {
        appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: `Falló verificación (${testCmd}); rama ${branch} conservada` });
        updatePlan((S) => {
          const c = S.cards.find((x) => x.id === card.id);
          if (c) {
            delete c.lease; c.col = "listo";
            c.notes = (c.notes ? c.notes + "\n" : "") + `Error en verificación (${runner.spec}): ${t1.out.slice(-400)}`;
          }
        });
        failedCards.add(card.id);
        stats.failed++;
        await cleanupWorktree(repoRoot, wtPath, branch, false);
        return;
      }
    }

    // Rebase sobre la rama base actual
    const rb0 = Date.now();
    let rb = await execGit(["rebase", baseBranch], wtPath);
    logDebug({ src: "swarm", op: "rebase", hiveId, card: card.id, runner: runner.spec, ok: rb.ok, ms: Date.now() - rb0, ...(rb.ok ? {} : { error: "conflicto" }) });
    if (!rb.ok) {
      await execGit(["rebase", "--abort"], wtPath);
      // Intento único con un runner de tier alto para resolver el conflicto semántico
      const resolver = runners.pickRunner("alto", { hiveId });
      let resolved = false;
      if (resolver && !stopping) {
        appendBoard({ kind: "info", card: card.id, runner: resolver.spec, hiveId, msg: `Conflicto al integrar ${branch}; invocando ${resolver.spec} para resolver` });
        const mg = await execGit(["merge", "--no-commit", "--no-ff", baseBranch], wtPath);
        if (!mg.ok) {
          const logFile = path.join(LOGS_DIR, hiveId, `${card.id}-conflict.log`);
          const res = await spawnRunnerProcess({
            cliObj: resolver.cliObj,
            model: resolver.model,
            prompt: `Resuelve los conflictos de git en este worktree para la tarjeta #${card.id} (${card.title}) preservando ambos cambios. Luego deja los archivos limpios sin marcadores de conflicto. No hagas push ni cambies de rama.`,
            cwd: wtPath,
            logFile,
            timeoutMs: Math.min(timeoutMs, 10 * 60 * 1000),
            activeChildren,
            hiveId,
          });
          logDebug({ src: "swarm", op: "conflict_resolve", hiveId, card: card.id, runner: resolver.spec, tier: "alto", ok: res.ok, ms: res.durationMs });
          if (res.ok) {
            await execGit(["add", "-A", "--", ".", ":!plan/data"], wtPath);
            const cm = await execGit(["commit", "--no-edit"], wtPath);
            if (cm.ok) {
              rb = await execGit(["rebase", baseBranch], wtPath);
              resolved = rb.ok;
              if (!resolved) await execGit(["rebase", "--abort"], wtPath);
            }
          }
        }
      }
      if (!resolved) {
        appendBoard({ kind: "hold", card: card.id, runner: runner.spec, hiveId, msg: `Conflicto de git al integrar ${branch}. Rama conservada para revisión.` });
        updatePlan((S) => {
          const c = S.cards.find((x) => x.id === card.id);
          if (c) { delete c.lease; c.col = "listo"; }
        });
        failedCards.add(card.id);
        stats.failed++;
        await cleanupWorktree(repoRoot, wtPath, branch, false);
        return;
      }
    }

    // Re-test tras rebase si aplica
    if (testCmd) {
      const t0 = Date.now();
      const t2 = await execShell(testCmd, wtPath);
      logDebug({ src: "swarm", op: "test_post", hiveId, card: card.id, runner: runner.spec, ok: t2.ok, ms: Date.now() - t0, ...(t2.ok ? {} : { error: t2.out.slice(-200) }) });
      if (!t2.ok) {
        appendBoard({ kind: "hold", card: card.id, runner: runner.spec, hiveId, msg: `Tests fallaron tras rebase en ${branch}. Rama conservada.` });
        updatePlan((S) => {
          const c = S.cards.find((x) => x.id === card.id);
          if (c) { delete c.lease; c.col = "listo"; }
        });
        failedCards.add(card.id);
        stats.failed++;
        await cleanupWorktree(repoRoot, wtPath, branch, false);
        return;
      }
    }

    // Fast-forward en la rama base (Single Writer!)
    const ahead = await execGit(["rev-list", "--count", `${baseBranch}..${branch}`], repoRoot);
    if (+ahead.stdout > 0) {
      const mg = await execGit(["merge", "--ff-only", branch], repoRoot);
      if (!mg.ok) {
        logDebug({ src: "swarm", op: "merge", hiveId, card: card.id, runner: runner.spec, ok: false, ms: Date.now() - mergeStart, error: mg.out });
        appendBoard({ kind: "hold", card: card.id, runner: runner.spec, hiveId, msg: `No se pudo integrar ${branch} en ${baseBranch}: ${mg.out}` });
        updatePlan((S) => {
          const c = S.cards.find((x) => x.id === card.id);
          if (c) { delete c.lease; c.col = "listo"; }
        });
        failedCards.add(card.id);
        stats.failed++;
        await cleanupWorktree(repoRoot, wtPath, branch, false);
        return;
      }
      stats.merges++;
    }

    await cleanupWorktree(repoRoot, wtPath, branch, true);
    // Solo pasa a Hecho si el intérprete marcó todos los pasos. Si faltan, el código queda integrado
    // pero la tarjeta se pausa y el compositor decide (marcarlos, crear otra tarjeta o darla por hecha).
    let pending = [];
    updatePlan((S) => {
      const c = S.cards.find((x) => x.id === card.id);
      const doneCol = (S.columns[S.columns.length - 1] || {}).id || "hecho";
      if (c) {
        delete c.lease;
        pending = (c.checklist || []).map((x, i) => ({ ...x, n: i + 1 })).filter((x) => !x.done);
        if (c.col !== "definir") c.col = pending.length ? "listo" : doneCol;
        const tag = `Integrado por ${runner.spec} (${branch})`;
        if (!(c.notes || "").includes(tag)) c.notes = (c.notes ? c.notes + "\n" : "") + tag;
      }
    });
    stats.completed++;
    logDebug({ src: "swarm", op: "merge", hiveId, card: card.id, runner: runner.spec, tier: card.tier || "medio", ok: true, ms: Date.now() - mergeStart, meta: { pendingSteps: pending.length } });
    appendBoard({ kind: "merge", card: card.id, runner: runner.spec, hiveId, msg: `Integrada en ${baseBranch} (${card.title})${pending.length ? ` · ${pending.length === 1 ? "falta 1 paso" : `faltan ${pending.length} pasos`}` : ""}` });
    if (pending.length) {
      appendBoard({ kind: "hold", card: card.id, runner: runner.spec, agent: "interprete", hiveId,
        msg: `Integrada en ${baseBranch}, pero faltan pasos sin marcar: ${pending.map((x) => `${x.n}. ${x.t}`).join(" · ")}. Revisa sus notas: márcalos con check si ya se cumplen, crea una tarjeta para lo que falte, o pásala a hecho; luego unhold.` });
      log(`✓ [${card.id}] integrada por ${runner.spec} · en pausa: ${pending.length === 1 ? "falta 1 paso" : `faltan ${pending.length} pasos`}`);
    } else {
      log(`✓ [${card.id}] integrada por ${runner.spec}`);
    }
  }

  async function runCardWorker(card, runner) {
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
      title: card.title,
      tier: card.tier || "medio",
      effort: card.effort || "",
      runner: runner.spec,
      branch: `plan/${card.id}`,
      startedAt: new Date().toISOString(),
      stage: handoff ? "relevo" : "ejecutando",
      scope: card.scope || [],
    });
    syncState(true);

    let wtPath = "", branch = `plan/${card.id}`;
    const cardTimeout = cardTimeoutMs(card, timeoutMs);
    try {
      updatePlan((S) => {
        const c = S.cards.find((x) => x.id === card.id);
        if (c) {
          c.col = "curso";
          c.lease = { runner: runner.spec, ...(card.effort ? { effort: card.effort } : {}), startedAt: new Date().toISOString(), ttlMs: cardTimeout + 5 * 60 * 1000 };
        }
      });

      const wt0 = Date.now();
      const wt = await prepareWorktree(repoRoot, card.id, { reuse: Boolean(handoff?.hadChanges) });
      wtPath = wt.wtPath; branch = wt.branch;
      logDebug({ src: "swarm", op: "worktree_create", hiveId, card: card.id, runner: runner.spec, ok: true, ms: Date.now() - wt0, meta: { reused: wt.reused } });

      const { plan } = readPlan();
      const prompt = buildWorkerPrompt({
        card,
        plan,
        repoRoot,
        boardEntries: readBoard({ limit: 40, hiveId }),
        testCmd,
        handoff,
        portBase,
      });
      const logFile = path.join(LOGS_DIR, hiveId, `${card.id}.log`);
      const via = runner.preferred ? ", elegido por el compositor" : runner.sameModel ? ", mismo modelo por otra cuenta" : "";
      log(`→ [${card.id}] ${handoff ? "relevo" : "lanzada"} en ${runner.spec}${card.effort ? ` (raz. ${card.effort})` : ""} (worktree ${branch}${wt.reused ? ", avance conservado" : ""}${via})`);
      const res = await spawnRunnerProcess({
        cliObj: runner.cliObj,
        model: runner.model,
        effort: card.effort || "",
        prompt,
        cwd: wtPath,
        logFile,
        timeoutMs: cardTimeout,
        activeChildren,
        hiveId,
        cardId: card.id,
        slot,
        portBase,
      });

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
        await cleanupWorktree(repoRoot, wtPath, branch, true);
        return;
      }

      // ¿El trabajador levantó un HOLD o movió la tarjeta a Por definir?
      const holdsNow = activeHolds(null, { hiveId });
      const latestCard = readPlan().plan.cards.find((x) => x.id === card.id);
      if (holdsNow.some((h) => h.card === card.id) || latestCard?.col === "definir") {
        updatePlan((S) => {
          const c = S.cards.find((x) => x.id === card.id);
          if (c) { delete c.lease; if (c.col === "curso") c.col = "listo"; }
        });
        await cleanupWorktree(repoRoot, wtPath, branch, true);
        handoffByCard.delete(card.id);
        log(`⏸ [${card.id}] pausada por HOLD/Por definir`);
        return;
      }

      // ¿Se quedó sin tokens / cuota a mitad de la tarea?
      // Conserva el avance parcial del worktree y cede la tarjeta a otro CLI del MISMO tier.
      // Guarda en un commit el avance del worktree para que otro agente lo continúe.
      const saveProgress = async (reason) => {
        await execGit(["add", "-A", "--", ".", ":!plan/data"], wtPath);
        const diff = await execGit(["diff", "--cached", "--quiet"], wtPath);
        let hadChanges = false;
        if (!diff.ok) {
          const wip = await execGit(["commit", "-m", `wip(${card.id}): avance parcial antes de relevo (${runner.spec})`], wtPath);
          hadChanges = wip.ok;
        } else {
          const ahead = await execGit(["rev-list", "--count", `${baseBranch}..${branch}`], repoRoot);
          hadChanges = +ahead.stdout > 0;
        }
        if (!hadChanges) await cleanupWorktree(repoRoot, wtPath, branch, true);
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
        updatePlan((S) => {
          const c = S.cards.find((x) => x.id === card.id);
          if (c) { delete c.lease; c.col = "listo"; }
        });
        stats.retried++;
        stats.handoffs++;
        log(`↻ [${card.id}] ${runner.spec} sin cuota (${cd.minutes}m); cediendo al siguiente CLI del tier ${card.tier || "medio"}${hadChanges ? " (avance conservado)" : ""}`);
        return;
      }

      // Tiempo límite: conserva lo hecho y lo pasa a otro modelo (prefiere otro CLI) en vez de empezar de cero.
      if (!res.ok && res.timedOut) {
        const mins = Math.round(cardTimeout / 60000);
        const hadChanges = await saveProgress("timeout");
        const alt = tried.size < 3 && runners.pickRunner(card.tier || "medio", { exclude: [...tried], excludeClis: [runner.cli], minQuotaPct, allowFallbackTier: true, hiveId, prefer: card.models || [], long: isLongCard(card), sameModelAs: runner.spec });
        updatePlan((S) => {
          const c = S.cards.find((x) => x.id === card.id);
          if (c) { delete c.lease; c.col = "listo"; }
        });
        if (alt) {
          appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: `Tiempo límite (${mins} min). ${hadChanges ? "Avance conservado; " : ""}sigue otro modelo. Log: ${path.relative(repoRoot, logFile)}` });
          stats.retried++;
          stats.handoffs++;
          log(`↻ [${card.id}] ${runner.spec} llegó al tiempo límite (${mins}m); ${hadChanges ? "avance conservado, " : ""}sigue otro modelo`);
        } else {
          appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: `Tiempo límite (${mins} min) y sin más modelos que probar.${hadChanges ? ` El avance queda en la rama plan/${card.id}.` : ""} Divide la tarjeta o súbele el razonamiento.` });
          failedCards.add(card.id);
          stats.failed++;
          log(`✗ [${card.id}] tiempo límite en ${runner.spec} (${mins}m)`);
        }
        return;
      }

      // Otro fallo
      if (!res.ok) {
        const why = `exit ${res.code}`;
        appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: `Falló (${why}). Log: ${path.relative(repoRoot, logFile)}` });
        updatePlan((S) => {
          const c = S.cards.find((x) => x.id === card.id);
          if (c) { delete c.lease; c.col = "listo"; }
        });
        await cleanupWorktree(repoRoot, wtPath, branch, true);
        handoffByCard.delete(card.id);
        const alt = runners.pickRunner(card.tier || "medio", { exclude: [...tried], minQuotaPct, allowFallbackTier: true, hiveId, prefer: card.models || [], long: isLongCard(card) });
        if (alt && tried.size < 2) {
          stats.retried++;
          log(`↻ [${card.id}] falló en ${runner.spec} (${why}); reintentando con ${alt.spec}`);
        } else {
          failedCards.add(card.id);
          stats.failed++;
          log(`✗ [${card.id}] falló en ${runner.spec} (${why})`);
        }
        return;
      }

      // Éxito: pasa a la cola Single-Writer de integración
      handoffByCard.delete(card.id);
      await enqueueMerge({ card, runner, wtPath, branch });
    } catch (err) {
      appendBoard({ kind: "error", card: card.id, runner: runner.spec, hiveId, msg: err.message });
      updatePlan((S) => {
        const c = S.cards.find((x) => x.id === card.id);
        if (c && c.col === "curso") { delete c.lease; c.col = "listo"; }
      });
      if (wtPath) await cleanupWorktree(repoRoot, wtPath, branch, false);
      failedCards.add(card.id);
      stats.failed++;
    } finally {
      workers.delete(card.id);
      syncState(true);
    }
  }

  // 5. Bucle principal de olas
  const runningPromises = new Set();
  const noRunnerPosted = new Set(); // tarjetas ya avisadas en el muro por falta de runner
  try {
    while (!stopping) {
      releaseExpiredLeases(timeoutMs, hiveId);
      const { plan } = readPlan();
      const holds = activeHolds(null, { hiveId });
      const inFlightCards = [...workers.keys()].map((id) => plan.cards.find((c) => c.id === id)).filter(Boolean);
      const ready = findReadyCards(plan, { planFilter, cardFilter, inFlightCards, holds, allowUnscoped, failedCards });

      let launched = 0;
      const inFlight = {};
      for (const w of workers.values()) inFlight[w.runner] = (inFlight[w.runner] || 0) + 1;
      for (const c of ready) {
        if (workers.size >= maxParallel) break;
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
        await Promise.race([...runningPromises, new Promise((r) => { tick = setTimeout(r, 15000); })]);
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

module.exports = { runSwarm, runCli, findReadyCards, buildWorkerPrompt };
