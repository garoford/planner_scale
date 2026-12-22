// Pruebas del inventario y el ranking de modelos, sin red ni CLIs.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const r = require("../plan/runners.js");

const m = (value, resolvedModel, displayName) => ({ value, resolvedModel, displayName });
const LISTA = [
  m("default", "claude-opus-5-6", "Default (recommended)"),
  m("opus", "claude-opus-5-6", "Opus 5.6"), m("sonnet", "claude-sonnet-5-6", "Sonnet 5.6"), m("haiku", "claude-haiku-5-5", "Haiku 5.5"),
  m("claude-opus-5-5", "claude-opus-5-5", "Opus 5.5"), m("claude-sonnet-5-5", "claude-sonnet-5-5", "Sonnet 5.5"),
  m("claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001", "Haiku 4.5"), m("claude-opus-5", "claude-opus-5", "Opus 5"),
];

test("claude: cada alias con su versión y la anterior aparte", () => {
  const { models, meta, listed } = r.pickClaudeModels(LISTA, "sonnet");
  assert.ok(listed);
  assert.deepEqual(models, ["sonnet", "opus", "haiku", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5-20251001"]);
  assert.deepEqual(meta.opus, { label: "Opus 5.6", id: "claude-opus-5-6" });
  const d = { clis: [{ id: "claude", models, modelMeta: meta }] };
  assert.equal(r.versionLabel(d, "claude:opus"), "Opus 5.6");
  assert.equal(r.versionLabel(d, "claude:claude-opus-5-5"), "");
  assert.equal(r.versionLabel(d, "grok:x"), "");
});

test("claude: el modelo por defecto no se repite y sin lista quedan los alias", () => {
  assert.equal(r.pickClaudeModels(LISTA, "claude-opus-5-6").models[0], "opus");
  assert.equal(r.pickClaudeModels(LISTA, "opus[1m]").models[0], "opus[1m]");
  const none = r.pickClaudeModels([], "");
  assert.deepEqual(none.models, ["opus", "sonnet", "haiku"]);
  assert.equal(none.listed, false);
});

test("ranking: una versión retirada conserva su último puntaje y no se confunde con la nueva", () => {
  const fila = (slug, suffix, intelligenceIndex) => ({ release: { slug }, name: slug + " (" + suffix + ")", suffix, intelligenceIndex });
  const d = { rankings: {
    "claude:opus": { score: 55.1, matched: "Claude Opus 5.5 (Max, Default Fallback)", slug: "claude-opus-5-5" },
    "agy:claude-opus-5-5": { score: 47.6, matched: "Claude Opus 5.5 (High, Default Fallback)", slug: "claude-opus-5-5" },
  } };
  const idx = r.buildSlugIndex([fila("claude-opus-5-6", "Max", 64.8), fila("claude-opus-5-6", "High", 61.2)]);
  r.addLastScores(d, idx);
  const go = (cli, model) => r.matchModelToLeaderboard(cli, model, idx);
  assert.equal(go("claude", "claude-opus-5-6").score, 64.8);
  assert.equal(go("claude", "opus").slug, "claude-opus-5-6");
  assert.deepEqual([go("claude", "claude-opus-5-5").score, go("claude", "claude-opus-5-5").old], [55.1, true]);
  assert.equal(go("agy", "claude-opus-5-5-high").score, 47.6);
  // Tras reordenar varias veces, el puntaje viejo sigue ahí.
  d.rankings = { "claude:opus": go("claude", "claude-opus-5-6"), "grok:claude-opus-5-5": go("grok", "claude-opus-5-5") };
  r.keepLastScores(d, idx);
  const idx2 = r.buildSlugIndex([fila("claude-opus-5-6", "Max", 65)]);
  r.addLastScores(d, idx2);
  assert.equal(r.matchModelToLeaderboard("agy", "claude-opus-5-5-high", idx2).score, 47.6);
  assert.equal(r.matchModelToLeaderboard("claude", "claude-opus-5-6", idx2).score, 65);
});

test("un modelo que pide créditos aparte cuenta como sin cuota y descansa un día", () => {
  const msg = "Fable 5.2 requires usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage";
  assert.ok(r.isQuotaError(msg, 1));
  assert.equal(r.parseCooldownMs(msg), 24 * 3600 * 1000);
});

/* ---------- Cuota de los terceros de grok ---------- */
const en = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();
const conGrok = (t, { quota, state, home = "" }) => {
  const fs = require("fs"), os = require("os"), path = require("path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "planner-prueba-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(__dirname, "../plan"), path.join(dir, "plan"), { recursive: true, filter: (s) => !s.startsWith(path.join(__dirname, "../plan/data")) });
  fs.mkdirSync(path.join(dir, "plan/data")); fs.mkdirSync(path.join(dir, "bin"));
  // Un grok de mentira que, como el de verdad, solo informa la cuota de sus modelos propios.
  fs.writeFileSync(path.join(dir, "bin/grok"), `#!/bin/sh
case "$1" in
  --version) echo "grok 1.0" ;;
  models) printf 'You are logged in\\n  - grok-4\\n  - gpt-x\\n  - claude-x\\n' ;;
  usage) echo '{"usedPercent":8,"period":"monthly","resetsAt":"${quota[0].resetAt}"}' ;;
esac
`, { mode: 0o755 });
  const specs = ["grok:gpt-x", "grok:claude-x", "grok:grok-4"];
  fs.writeFileSync(path.join(dir, "plan/data/runners.json"), JSON.stringify({ version: 1, scannedAt: en(0), clis: [{ id: "grok", name: "Grok", bin: "grok", auth: true, models: ["grok-4", "gpt-x", "claude-x"], quota, quotaAt: en(0) }], tiers: { alto: specs, medio: [], bajo: [] }, rankings: {}, state }));
  const { execFileSync } = require("child_process");
  return (code) => JSON.parse(execFileSync(process.execPath, ["-e", `const r=require("./plan/runners.js");(async()=>{${code}})().then(x=>console.log(JSON.stringify(x)))`], { cwd: dir, encoding: "utf8", env: { ...process.env, HOME: home || dir, PATH: path.join(dir, "bin") + ":/usr/bin:/bin" } }));
};
const PROPIOS = (h) => ({ group: "Modelos Grok", window: "mensual", remainingPct: 92, resetAt: en(h) });
const RESTA = 'const d=r.readRunners();return ["gpt-x","claude-x","grok-4"].map(m=>r.quotaForSpec(d,"grok:"+m)?.remainingPct??null)';

test("grok: un tercero sin cuota agota a todos los terceros, no a los propios", (t) => {
  const go = conGrok(t, { quota: [PROPIOS(30)], state: {} });
  assert.deepEqual(go(RESTA), [null, null, 92]);
  go('return r.markCooldown("grok:gpt-x",{reason:"quota",output:"usage limit"})');
  assert.deepEqual(go(RESTA), [0, 0, 92]);
  assert.equal(go('return r.pickRunner("alto",{allowFallbackTier:true})').spec, "grok:grok-4");
});

test("grok: escanear o consultar la cuota no olvida que los terceros están agotados", (t) => {
  const go = conGrok(t, { quota: [PROPIOS(30)], state: {} });
  go('return r.markCooldown("grok:gpt-x",{reason:"quota",output:"usage limit"})');
  const dato = 'const g=JSON.parse(require("fs").readFileSync("plan/data/runners.json")).clis.find(c=>c.id==="grok");return g.quota.filter(q=>q.learned).length';
  go("await r.scan();return 1");
  assert.equal(go(dato), 1);
  go("await r.refreshQuotas({force:true});return 1");
  assert.equal(go(dato), 1);
  assert.deepEqual(go(RESTA), [0, 0, 92]);
});

test("grok: si solo quedó la pausa de un modelo, se recupera para el grupo y vuelven juntos", (t) => {
  const go = conGrok(t, { quota: [PROPIOS(30)], state: { "grok:claude-x": { status: "cooldown", reason: "quota", cooldownUntil: en(33) } } });
  assert.deepEqual(go(RESTA), [0, 0, 92]);
  const [reset, pausa] = go('const d=r.readRunners();return [r.quotaForSpec(d,"grok:gpt-x").resetAt,d.state["grok:claude-x"].cooldownUntil]');
  assert.equal(reset, pausa);
  assert.ok(Date.parse(reset) < Date.now() + 31 * 3600 * 1000);
  // Reactivar uno los levanta todos.
  go('return r.markReady("grok:gpt-x")');
  assert.deepEqual(go(RESTA), [null, null, 92]);
});

test("grok: una pausa que no es de cuota no afecta a los demás", (t) => {
  const go = conGrok(t, { quota: [PROPIOS(30)], state: { "grok:claude-x": { status: "cooldown", reason: "manual", cooldownUntil: en(3) } } });
  assert.deepEqual(go(RESTA), [null, null, 92]);
});

test("grok: lo que aprende un proyecto vale para los demás del mismo usuario, y reactivar también", (t) => {
  const fs = require("fs"), os = require("os"), path = require("path");
  const casa = () => { const h = fs.mkdtempSync(path.join(os.tmpdir(), "planner-casa-")); t.after(() => fs.rmSync(h, { recursive: true, force: true })); return h; };
  const home = casa(), nuevo = () => conGrok(t, { quota: [PROPIOS(30)], state: {}, home });
  const a = nuevo(), b = nuevo(), ajeno = conGrok(t, { quota: [PROPIOS(30)], state: {}, home: casa() });
  const agotar = 'return r.markCooldown("grok:gpt-x",{reason:"quota",output:"usage limit"})';
  a(agotar);
  assert.deepEqual(b(RESTA), [0, 0, 92]);
  assert.deepEqual(ajeno(RESTA), [null, null, 92]);
  // Un proyecto que se entera después y guarda su archivo no cambia nada.
  b("await r.refreshQuotas({force:true});return 1");
  assert.deepEqual(a(RESTA), [0, 0, 92]);
  // Reactivar en uno los levanta en todos, también en el que tuvo el error.
  b('return r.markReady("grok:claude-x")');
  assert.deepEqual(b(RESTA), [null, null, 92]);
  assert.deepEqual(a(RESTA), [null, null, 92]);
  assert.equal(a('return r.readRunners().state["grok:gpt-x"].status'), "ready");
  // Y si vuelve a fallar, manda lo último.
  b(agotar);
  assert.deepEqual(a(RESTA), [0, 0, 92]);
});

test("grok: un dato compartido vencido o dañado no afecta", (t) => {
  const fs = require("fs"), os = require("os"), path = require("path");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "planner-casa-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const f = path.join(home, ".cache/planner_scale/cuotas.json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const go = conGrok(t, { quota: [PROPIOS(30)], state: {}, home });
  fs.writeFileSync(f, JSON.stringify({ grok: { out: true, resetAt: en(-1), at: en(-50) } }));
  assert.deepEqual(go(RESTA), [null, null, 92]);
  fs.writeFileSync(f, "{roto");
  assert.deepEqual(go(RESTA), [null, null, 92]);
});
