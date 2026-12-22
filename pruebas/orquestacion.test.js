// Pruebas de la orquestación con un CLI de mentira: node --test pruebas/*.test.js
// Cada una copia plan/ a un proyecto temporal con su propio git, así que no tocan nada de este repo.
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const TALLER = path.resolve(__dirname, "..");
const FAKE = path.join(__dirname, "cli-falso.js");
const GIT = ["-c", "user.name=prueba", "-c", "user.email=prueba@example.com"];

function proyecto(t, { workspace = false, models = ["m1", "m2", "m3"] } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "planner-prueba-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "proyecto"), fakeLog = path.join(base, "log");
  fs.mkdirSync(dir); fs.mkdirSync(fakeLog);
  fs.cpSync(path.join(TALLER, "plan"), path.join(dir, "plan"), { recursive: true, filter: (s) => !s.startsWith(path.join(TALLER, "plan", "data")) });
  fs.mkdirSync(path.join(dir, "plan", "data"));
  const planFile = path.join(dir, "plan", "data", "plan.json");
  fs.writeFileSync(planFile, execFileSync("git", ["show", "HEAD:plan/data/plan.json"], { cwd: TALLER }));
  const now = new Date().toISOString();
  const specs = models.map((m) => "gemini:" + m);
  fs.writeFileSync(path.join(dir, "plan", "data", "runners.json"), JSON.stringify({
    version: 1, scannedAt: now, quotaCheckedAt: now, classified: true, minQuotaPct: 15,
    clis: [{ id: "gemini", name: "Falso", bin: FAKE, auth: true, models, quota: [{ group: "g", window: "5h", remainingPct: 90 }], quotaAt: now }],
    tiers: { alto: specs, medio: specs, bajo: specs }, groupTiers: {}, rankings: {}, state: {},
  }));
  const env = { ...process.env, FAKE_LOG: fakeLog, PLANNER_NO_SCAN: "1",
    GIT_AUTHOR_NAME: "prueba", GIT_AUTHOR_EMAIL: "prueba@example.com", GIT_COMMITTER_NAME: "prueba", GIT_COMMITTER_EMAIL: "prueba@example.com" };
  for (const k of Object.keys(env)) if (/^PLANNER_(CARD|HIVE|AGENT|SLOT|PORT_BASE|TRAMO_MAX|MAX_PER_CLI|PORT_START)$/.test(k)) delete env[k];
  const repo = (d) => {
    fs.mkdirSync(path.join(d, "src"), { recursive: true });
    fs.writeFileSync(path.join(d, "src", "base.txt"), "base\n");
    fs.writeFileSync(path.join(d, ".gitignore"), "plan/\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: d });
    execFileSync("git", ["add", "-A"], { cwd: d });
    execFileSync("git", [...GIT, "commit", "-qm", "inicio"], { cwd: d });
  };
  if (workspace) { repo(path.join(dir, "front")); repo(path.join(dir, "back")); } else repo(dir);
  const p = {
    dir, env,
    git: (...a) => execFileSync("git", [...GIT, ...a], { cwd: dir, encoding: "utf8" }).trim(),
    cli: (args, extra = {}) => execFileSync("node", ["plan/cli.js", ...args], { cwd: dir, encoding: "utf8", stdio: "pipe", env: { ...env, ...extra } }),
    rechaza: (args, re, extra) => assert.throws(() => p.cli(args, extra), (e) => { assert.match(String(e.stderr), re); return true; }),
    plan: () => JSON.parse(fs.readFileSync(planFile, "utf8")),
    edit: (fn) => { const S = p.plan(); fn(S); fs.writeFileSync(planFile, JSON.stringify(S, null, 2)); },
    card: (id) => p.plan().cards.find((c) => c.id === id),
    cols: () => Object.fromEntries(p.plan().cards.map((c) => [c.id, c.col])),
    nueva: (fake = {}, { deps = "", scope = (fake.files || []).join(","), min = "" } = {}) => {
      p.cli(["nueva", "Tarjeta", "--col", "listo", ...(scope ? ["--scope", scope] : []), ...(deps ? ["--deps", deps] : []), ...(min ? ["--minutos", String(min)] : []), "--nota", "FAKE " + JSON.stringify(fake)]);
      const id = p.plan().cards.at(-1).id;
      p.cli(["paso", id, "hacer"]);
      return id;
    },
    swarm: (args = [], { onOut } = {}) => new Promise((resolve) => {
      const ch = spawn("node", ["plan/cli.js", "swarm", "--foreground", ...args], { cwd: dir, env });
      let out = "";
      const f = (d) => { out += d; onOut?.(out, ch); };
      ch.stdout.on("data", f); ch.stderr.on("data", f);
      ch.on("close", (code) => resolve({ out, code }));
    }),
    runs: (id) => fs.readdirSync(fakeLog).filter((f) => f.startsWith(id + ".")).sort().map((f) => JSON.parse(fs.readFileSync(path.join(fakeLog, f), "utf8"))),
    ops: () => fs.readFileSync(path.join(dir, "plan", "data", "debug.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)),
    ramas: () => p.git("branch", "--list", "plan/*").replace(/[ *+]/g, ""),
    lee: (f) => fs.readFileSync(path.join(dir, f), "utf8"),
  };
  return p;
}

// Cada prueba tiene su propio proyecto y casi todo es espera, así que corren varias a la vez.
describe("orquestación", { concurrency: 6 }, () => {

test("una cadena va en un tramo y se corta donde hay paralelo", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"] });
  p.nueva({ files: ["src/2"] }, { deps: "c1" });
  p.nueva({ files: ["src/3"] }, { deps: "c2" });
  p.nueva({ files: ["src/4"] }, { deps: "c2" });
  p.nueva({ files: ["src/5"] });
  assert.match(p.cli(["swarm", "--dry-run"]), /Paralelo útil según dependencias: 2/);
  const { out } = await p.swarm();
  assert.deepEqual(new Set(Object.values(p.cols())), new Set(["hecho"]), out);
  assert.equal(p.runs("c2").length, 0);
  assert.equal(p.git("log", "--oneline", "--grep", "c1,c2").split("\n").length, 1);
  assert.equal(p.ramas(), "");
});

test("una prueba que falla conserva la rama y no frena a las demás", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/ROTO"] });
  p.nueva({ files: ["src/ok"] });
  await p.swarm(["--test", "test ! -f src/ROTO"]);
  assert.deepEqual(p.cols(), { c1: "listo", c2: "hecho" });
  assert.match(p.card("c1").notes, /Error en verificación/);
  assert.equal(p.ramas(), "plan/c1");
  assert.ok(!fs.existsSync(path.join(p.dir, "src/ROTO")));
});

test("la segunda prueba solo corre si la rama base cambió", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"] });
  p.nueva({ files: ["src/2"] });
  await p.swarm(["--test", "sleep 1"]);
  const ops = p.ops().map((x) => x.op);
  assert.equal(ops.filter((x) => x === "test_post_skip").length, 1);
  assert.equal(ops.filter((x) => x === "test_post").length, 1);
});

test("cada prueba recibe sus puertos y un choque entre pruebas se repite a solas", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"] });
  p.nueva({ files: ["src/2"] });
  p.nueva({ files: ["src/3"] });
  const lock = path.join(p.dir, "..", "bd"), ports = path.join(p.dir, "..", "puertos");
  const { out } = await p.swarm(["--test", `echo $PLANNER_PORT_BASE >> ${ports}; mkdir ${lock} || exit 1; sleep 2; rmdir ${lock}`]);
  assert.deepEqual(p.cols(), { c1: "hecho", c2: "hecho", c3: "hecho" }, out);
  assert.match(out, /se repite a solas/);
  assert.equal(new Set(fs.readFileSync(ports, "utf8").trim().split("\n")).size, 3);
});

test("una pausa conserva el avance y al retomarla la rama está al día con la base", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"], hold: 1 });
  await p.swarm();
  assert.equal(p.card("c1").col, "listo");
  assert.equal(p.ramas(), "plan/c1");
  // Lo que faltaba llega a la rama base mientras está en pausa.
  fs.writeFileSync(path.join(p.dir, "src/contrato.txt"), "ya está\n");
  p.git("add", "src/contrato.txt"); p.git("commit", "-qm", "contrato");
  p.cli(["unhold", "c1"]);
  const { out } = await p.swarm();
  const second = p.runs("c1")[1];
  assert.ok(second.seen.includes("src/1") && second.seen.includes("src/contrato.txt"));
  assert.match(second.prompt, /## Intento anterior[\s\S]*al día con la rama base/);
  assert.equal(p.card("c1").col, "hecho", out);
  assert.equal(p.lee("src/1"), "c1 ejecución 1\nc1 ejecución 2\n");
  assert.equal(p.ramas(), "");
});

test("si la rama retomada choca con la base, se sigue con el avance intacto y se avisa", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/base.txt"], hold: 1 });
  await p.swarm();
  fs.writeFileSync(path.join(p.dir, "src/base.txt"), "otra cosa\n");
  p.git("commit", "-qam", "choque");
  p.cli(["unhold", "c1"]);
  await p.swarm();
  assert.match(p.runs("c1")[1].prompt, /no se pudo poner al día/);
  assert.match(p.git("log", "--all", "--oneline"), /wip\(c1\)/);
});

test("una pausa a mitad de tramo integra lo anterior", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"] });
  p.nueva({ files: ["src/2"], hold: 1 }, { deps: "c1" });
  p.nueva({ files: ["src/3"] }, { deps: "c2" });
  await p.swarm();
  assert.deepEqual(p.cols(), { c1: "hecho", c2: "listo", c3: "listo" });
});

test("las tarjetas del tramo sin empezar se relanzan", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"] });
  p.nueva({ files: ["src/2"], skip: true }, { deps: "c1" });
  const { out } = await p.swarm();
  assert.equal(p.card("c1").col, "hecho");
  assert.match(out, /sin empezar en el tramo/);
  assert.ok(p.runs("c2").length >= 1);
});

test("un relevo pedido por el intérprete sigue con otro modelo y su avance", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"], relevo: 1 });
  const { out } = await p.swarm();
  const [a, b] = p.runs("c1");
  assert.match(a.prompt, /Tiempo: 15 min, hasta las \d\d:\d\d/);
  assert.notEqual(a.model, b.model);
  assert.ok(b.seen.includes("src/1"));
  assert.equal(p.card("c1").col, "hecho", out);
});

test("un relevo sin más modelos conserva la rama", async (t) => {
  const p = proyecto(t, { models: ["m1"] });
  p.nueva({ files: ["src/1"], relevo: 1 });
  await p.swarm();
  assert.equal(p.card("c1").col, "listo");
  assert.equal(p.ramas(), "plan/c1");
});

test("al límite: quien escribe archivos recibe prórroga; quien no hace nada se corta y se releva", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"], mute: 70, writes: true }, { min: 1 });
  p.nueva({ files: ["src/2"], mute: 70 }, { min: 1 });
  const { out } = await p.swarm();
  assert.match(out, /⏱ \[c1\]/);
  assert.doesNotMatch(out, /⏱ \[c2\]/);
  assert.equal(p.runs("c1").length, 1);
  assert.equal(p.runs("c2").length, 2);
  assert.deepEqual(p.cols(), { c1: "hecho", c2: "hecho" }, out);
});

test("detener durante la prueba devuelve la tarjeta a Listo con su rama", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"] });
  let sent = false;
  await p.swarm(["--test", "touch ../../../../../probando; sleep 30"], { onOut: (_, ch) => {
    if (sent) return;
    sent = true;
    const iv = setInterval(() => {
      if (!fs.existsSync(path.join(p.dir, "..", "probando"))) return;
      clearInterval(iv); ch.kill("SIGINT");
    }, 100);
  } });
  assert.equal(p.card("c1").col, "listo");
  assert.doesNotMatch(p.card("c1").notes, /Error en verificación/);
  assert.equal(p.ramas(), "plan/c1");
});

// Detiene la ejecución (o la mata) cuando el intérprete de c1 ya escribió algo en su worktree.
const alEscribir = (p, fn) => {
  let sent = false;
  return { onOut: (_, ch) => {
    if (sent) return;
    sent = true;
    const iv = setInterval(() => {
      if (!fs.existsSync(path.join(p.dir, "plan/data/.worktrees/c1/c1-vivo.txt"))) return;
      clearInterval(iv); fn(ch);
    }, 100);
  } };
};

test("detener con el intérprete trabajando conserva su avance", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"], mute: 60, writes: true });
  await p.swarm([], alEscribir(p, (ch) => ch.kill("SIGTERM")));
  assert.equal(p.card("c1").col, "listo");
  assert.equal(p.ramas(), "plan/c1");
  const { out } = await p.swarm();
  assert.ok(p.runs("c1")[1].seen.includes("c1-vivo.txt"));
  assert.equal(p.card("c1").col, "hecho", out);
  assert.equal(p.ramas(), "");
});

test("si la ejecución muere de golpe, lo que quedó sin commit se recupera", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"], mute: 60, writes: true });
  await p.swarm([], alEscribir(p, (ch) => { ch.kill("SIGKILL"); process.kill(p.runs("c1")[0].pid, "SIGKILL"); }));
  p.edit((S) => { S.cards[0].col = "listo"; delete S.cards[0].lease; });
  const { out } = await p.swarm();
  assert.ok(p.runs("c1")[1].seen.includes("c1-vivo.txt"));
  assert.equal(p.card("c1").col, "hecho", out);
  assert.match(p.git("log", "--oneline"), /avance recuperado/);
});

test("si el CLI falla a mitad, otro modelo sigue con su avance", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"], crash: 1 });
  const { out } = await p.swarm();
  const [a, b] = p.runs("c1");
  assert.notEqual(a.model, b.model);
  assert.match(b.prompt, /## Relevo por error/);
  assert.equal(p.lee("src/1"), "c1 ejecución 1\nc1 ejecución 2\n");
  assert.equal(p.card("c1").col, "hecho", out);
  assert.equal(p.ramas(), "");
});

test("si el CLI falla y no hay más modelos, la rama queda", async (t) => {
  const p = proyecto(t, { models: ["m1"] });
  p.nueva({ files: ["src/1"], crash: 1 });
  await p.swarm();
  assert.equal(p.card("c1").col, "listo");
  assert.equal(p.ramas(), "plan/c1");
  assert.match(p.git("show", "plan/c1:src/1"), /ejecución 1/);
});

test("si el commit al integrar falla, la tarjeta vuelve a Listo con su avance", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1"] });
  fs.writeFileSync(path.join(p.dir, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const { out } = await p.swarm();
  assert.equal(p.card("c1").col, "listo", out);
  assert.match(p.git("show", "plan/c1:src/1"), /ejecución 1/);
});

test("la que espera un archivo de otra se reanuda sola, con su avance y el mismo modelo", async (t) => {
  const p = proyecto(t, { models: ["m1"] });
  p.nueva({ files: ["src/x"], mute: 6 });
  p.nueva({ files: ["src/2"], ampliar: "src/x", espera: true });
  const { out } = await p.swarm();
  const [a, b] = p.runs("c2");
  assert.match(a.replies[0], /--espera src\/x/);
  assert.match(a.replies[1], /HOLD activo/);
  assert.match(out, /▶ \[c2\] se reanuda/);
  assert.ok(b.seen.includes("src/2") && b.seen.includes("src/x"));
  assert.deepEqual(p.cols(), { c1: "hecho", c2: "hecho" }, out);
  assert.equal(p.lee("src/x"), "c1 ejecución 1\nc2 ejecución 2\n");
  assert.equal(p.runs("c2").length, 2);
  assert.equal(p.ramas(), "");
});

test("si la que tiene el archivo no se integra, la pausa sigue hasta que lo haga", async (t) => {
  const p = proyecto(t, { models: ["m1"] });
  p.nueva({ files: ["src/x"], mute: 6, crash: 1 });
  p.nueva({ files: ["src/2"], ampliar: "src/x", espera: true });
  await p.swarm();
  assert.deepEqual(p.cols(), { c1: "listo", c2: "listo" });
  assert.match(p.cli(["board"]), /Holds activos\n.*\[c2\]/);
  const { out } = await p.swarm();
  assert.deepEqual(p.cols(), { c1: "hecho", c2: "hecho" }, out);
});

test("dos pausas que se esperan entre sí no se quedan bloqueadas", () => {
  const { freedWaits } = require("../plan/swarm.js");
  const col = (id, c = "listo") => ({ id, col: c });
  const w = (card, ts, ...cards) => ({ card, ts, wait: { cards, paths: ["x"] } });
  const go = (cards, holds, board = [], run = []) => freedWaits({ columns: [{ id: "listo" }, { id: "hecho" }], cards }, holds, board, run).map((h) => h.card);
  assert.deepEqual(go([col("c1"), col("c2")], [w("c1", "2", "c2"), w("c2", "1", "c1")]), ["c2"]);
  // Con un tercero fuera del círculo que sigue sin integrarse, nadie avanza todavía.
  assert.deepEqual(go([col("c1"), col("c2"), col("c3")], [w("c1", "2", "c2"), w("c2", "1", "c1", "c3")]), []);
  assert.deepEqual(go([col("c1"), col("c2", "curso")], [w("c1", "1", "c2")]), []);
  assert.deepEqual(go([col("c1"), col("c2", "hecho")], [w("c1", "1", "c2")]), ["c1"]);
  assert.deepEqual(go([col("c1"), col("c2", "hecho")], [w("c1", "1", "c2")], [], ["c1"]), []);
  assert.deepEqual(go([col("c1"), col("c2")], [w("c1", "1", "c2")], [{ kind: "merge", card: "c2", ts: "3" }]), ["c1"]);
  assert.deepEqual(go([col("c1")], [w("c1", "1", "c9")]), ["c1"]);
});

test("--espera solo vale para lo que tiene otra tarjeta en curso", (t) => {
  const p = proyecto(t);
  p.nueva({}, { scope: "src/a" });
  p.nueva({}, { scope: "src/b" });
  p.edit((S) => { for (const c of S.cards) { c.col = "curso"; c.lease = { runner: "x", startedAt: new Date().toISOString() }; } });
  const yo = { PLANNER_CARD: "c1" };
  p.rechaza(["hold", "c1", "m", "--espera", "src/libre"], /ya está libre/, yo);
  p.rechaza(["hold", "c1", "m", "--espera", "src/a"], /ya está en tu scope/, yo);
  p.rechaza(["hold", "motivo", "--espera", "src/b"], /necesita la tarjeta/, yo);
  assert.doesNotMatch(p.cli(["board"]), /Holds activos/);
  assert.match(p.cli(["hold", "c1", "m", "--espera", "src/b"], yo), /Espera src\/b \(en curso en c2\)/);
});

test("ampliar concede un archivo libre a un intérprete en marcha", async (t) => {
  const p = proyecto(t);
  p.nueva({ files: ["src/1", "app/[id].tsx"], ampliar: "app/[id].tsx" }, { scope: "src/1" });
  await p.swarm();
  assert.match(p.runs("c1")[0].replies[0], /ya es de tu scope/);
  assert.deepEqual(p.card("c1").scope, ["src/1", "app/[id].tsx"]);
  assert.equal(p.card("c1").col, "hecho");
});

test("ampliar rechaza lo ajeno, lo amplio y lo sensible", (t) => {
  const p = proyecto(t);
  p.nueva({}, { scope: "src/a" });
  p.nueva({}, { scope: "src/b" });
  p.nueva({}, { scope: "src/c" });
  p.rechaza(["ampliar", "c1", "x.js", "--por", "m"], /no está en ejecución/);
  const lease = { runner: "x", startedAt: new Date().toISOString() };
  p.edit((S) => { for (const c of S.cards.slice(0, 2)) { c.col = "curso"; c.lease = { ...lease }; } });
  const yo = { PLANNER_CARD: "c1" };
  const no = (ruta, re) => p.rechaza(["ampliar", "c1", ruta, "--por", "m"], re, yo);
  no("src/b/x.js", /lo tiene en curso c2/);
  no("src", /carpeta/);
  no("lib/", /carpetas/);
  no("src/**", /comodines/);
  no("../fuera.js", /fuera del proyecto/);
  no("back/.env.local", /usa hold/);
  no("plan/cli.js", /usa hold/);
  p.rechaza(["ampliar", "c1", "x.js"], /falta el motivo/, yo);
  p.rechaza(["ampliar", "c2", "x.js", "--por", "m"], /no es tu tarjeta/, yo);
  assert.deepEqual(p.card("c1").scope, ["src/a"]);
  // Una tarjeta en Listo no bloquea: cuando arranque verá el scope ampliado de c1.
  p.cli(["ampliar", "c1", "src/c/x.js", path.join(p.dir, "plan/data/.worktrees/c1/lib/y.js"), "--por", "m"], yo);
  assert.deepEqual(p.card("c1").scope, ["src/a", "src/c/x.js", "lib/y.js"]);
  p.rechaza(["ampliar", "c1", "1.js", "2.js", "3.js", "4.js", "--por", "m"], /máximo 5/, yo);
});

test("workspace de varios repos: la pausa conserva el avance y ampliar no cruza de repo", async (t) => {
  const p = proyecto(t, { workspace: true });
  p.nueva({ files: ["front/src/1"], hold: 1, ampliar: "back/src/x" }, { scope: "front" });
  await p.swarm();
  assert.match(p.runs("c1")[0].replies[0], /en un repo que no tienes/);
  assert.match(execFileSync("git", ["branch"], { cwd: path.join(p.dir, "front"), encoding: "utf8" }), /plan\/c1/);
  p.cli(["unhold", "c1"]);
  const { out } = await p.swarm();
  assert.equal(p.card("c1").col, "hecho", out);
  assert.equal(p.lee("front/src/1"), "c1 ejecución 1\nc1 ejecución 2\n");
});

test("la CLI avisa al intérprete cuando le queda poco tiempo", (t) => {
  const p = proyecto(t);
  p.nueva({}, { scope: "src/a" });
  const { spawnSync } = require("child_process");
  const ver = (min) => {
    p.edit((S) => { S.cards[0].col = "curso"; S.cards[0].lease = { runner: "x", startedAt: new Date(Date.now() - (20 - min) * 60000).toISOString(), limitAt: new Date(Date.now() + min * 60000).toISOString() }; });
    return spawnSync("node", ["plan/cli.js", "ver", "c1"], { cwd: p.dir, encoding: "utf8", env: { ...p.env, PLANNER_CARD: "c1" } });
  };
  assert.equal(ver(10).stderr, "");
  assert.match(ver(3).stderr, /Te quedan 3 min/);
  JSON.parse(ver(3).stdout);
});

});
