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
