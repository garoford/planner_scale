// Cola de mensajes y edición de los ya enviados, con un claude de mentira: node --test pruebas/chat.test.js
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PLAN = path.resolve(__dirname, "..", "plan");
const LOG = path.join(os.tmpdir(), `planner-chat-${process.pid}.log`);
process.env.FAKE_LOG = LOG;

function chatDe(t, { cli = "claude", role = "consult" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "planner-chat-"));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(LOG, { force: true }); });
  fs.writeFileSync(LOG, "");
  fs.cpSync(PLAN, path.join(dir, "plan"), { recursive: true, filter: (s) => !s.startsWith(path.join(PLAN, "data")) && !s.startsWith(path.join(PLAN, "vendor")) });
  fs.mkdirSync(path.join(dir, "plan", "data"));
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(dir, "plan", "data", "runners.json"), JSON.stringify({
    version: 1, scannedAt: now, quotaCheckedAt: now, classified: true,
    clis: [{ id: cli, name: "Falso", bin: path.join(__dirname, "chat-falso.js"), auth: true, models: ["m1"], quota: [], quotaAt: now }],
    tiers: { alto: [`${cli}:m1`], medio: [], bajo: [] }, groupTiers: {}, rankings: {}, state: {},
  }));
  const chat = require(path.join(dir, "plan", "chat.js"));
  const { id } = chat.createAgent({ role, cli, model: "m1" });
  const c = {
    chat, id,
    get: () => chat.readChats().agents[0],
    di: (text) => chat.postMessage(id, { text }),
    mios: () => c.get().messages.filter((m) => m.role === "user").map((m) => m.text),
    cola: () => (c.get().queue || []).map((q) => q.text),
    runs: () => fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    hasta: async (fn, que) => {
      for (let i = 0; i < 160; i++) { if (fn(c.get())) return; await new Promise((r) => setTimeout(r, 50)); }
      assert.fail(`No pasó: ${que}\n${JSON.stringify(c.get(), null, 1)}`);
    },
    quieto: (n) => c.hasta((a) => a.status !== "running" && c.runs().length >= n && !a.messages.at(-1)?.streaming, `${n} turnos y quieto`),
    corre: (n) => c.hasta((a) => a.status === "running" && c.runs().length >= n, `turno ${n} en marcha`),
  };
  return c;
}

describe("chat", { concurrency: 1 }, () => {

test("lo que se manda mientras responde sale solo, en orden", async (t) => {
  const c = chatDe(t);
  c.di("espera"); c.di("dos"); const { queued } = c.di("tres"); c.di("cuatro");
  assert.deepEqual(c.cola(), ["dos", "tres", "cuatro"]);
  c.chat.editQueued(c.id, queued, { text: "tres bis" });
  await c.quieto(4);
  assert.deepEqual(c.mios(), ["espera", "dos", "tres bis", "cuatro"]);
  assert.equal(c.get().queue, undefined);
  assert.throws(() => c.chat.editQueued(c.id, queued, { text: "tarde" }), /ya no está en la cola/);
});

test("la cola espera si la respuesta pregunta algo, y sigue tras contestar", async (t) => {
  const c = chatDe(t);
  c.di("pregunta"); c.di("dos");
  await c.quieto(1); await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual([c.cola(), c.get().queueHold], [["dos"], "question"]);
  c.di("la A");
  await c.quieto(3);
  assert.deepEqual(c.mios(), ["pregunta", "la A", "dos"]);
});

test("detener o fallar pausa la cola; se puede quitar, enviar uno o continuar", async (t) => {
  const c = chatDe(t);
  c.di("lento"); c.di("dos"); c.di("falla"); c.di("cuatro"); const { queued } = c.di("cinco"); const quitar = c.di("seis");
  await c.corre(1);
  c.chat.stopTurn(c.id);
  await c.quieto(1);
  assert.equal(c.get().queueHold, "stopped");
  assert.equal(c.get().messages.at(-1).stopped, true);
  c.chat.removeQueued(c.id, quitar.queued);
  c.chat.sendQueuedNow(c.id);
  await c.quieto(3);
  assert.deepEqual([c.cola(), c.get().queueHold], [["cuatro", "cinco"], "error"]);
  c.chat.sendQueuedNow(c.id, queued);
  await c.quieto(5);
  assert.deepEqual(c.mios(), ["lento", "dos", "falla", "cinco", "cuatro"]);
});

test("enviar ahora corta la respuesta en curso", async (t) => {
  const c = chatDe(t);
  c.di("lento"); c.di("dos"); const { queued } = c.di("urgente");
  await c.corre(1);
  c.chat.sendQueuedNow(c.id, queued);
  await c.quieto(3);
  assert.deepEqual(c.mios(), ["lento", "urgente", "dos"]);
});

test("editar un mensaje anterior borra lo de después y claude vuelve a ese punto de su sesión", async (t) => {
  const c = chatDe(t);
  c.di("uno"); await c.quieto(1);
  c.di("edita"); await c.quieto(2);
  c.di("tres"); await c.quieto(3);
  c.chat.resendMessage(c.id, { messageId: c.get().messages[2].id, text: "dos bien" });
  await c.quieto(4);
  assert.deepEqual(c.mios(), ["uno", "dos bien"]);
  const r = c.runs()[3];
  assert.deepEqual([r.resume, r.cut, r.fork], ["sesion-1", "marca-1", true]);
  assert.match(r.prompt, /siguen cambiados/);
  assert.doesNotMatch(r.prompt, /Historial de esta conversación/);
  c.di("sigue"); await c.quieto(5);
  assert.deepEqual([c.runs()[4].resume, c.runs()[4].cut], ["sesion-4", ""]);
});

test("editar mientras responde lo detiene y reenvía; el primero empieza sesión nueva", async (t) => {
  const c = chatDe(t);
  c.di("lento"); c.di("en cola"); await c.corre(1);
  c.chat.resendMessage(c.id, { messageId: c.get().messages[0].id, text: "bien" });
  await c.quieto(3);
  assert.deepEqual(c.mios(), ["bien", "en cola"]);
  assert.equal(c.runs()[1].resume, "");
});

test("sin punto de retorno, sigue con el historial del chat y sin lo descartado", async (t) => {
  const c = chatDe(t);
  c.di("uno"); await c.quieto(1);
  c.di("secreto"); await c.quieto(2);
  const d = c.chat.readChats(); d.agents[0].messages[1].mark.at = "marca-perdida";
  fs.writeFileSync(c.chat.CHATS_FILE, JSON.stringify(d));
  c.chat.resendMessage(c.id, { messageId: d.agents[0].messages[2].id, text: "dos bien" });
  await c.quieto(4);
  assert.deepEqual(c.mios(), ["uno", "dos bien"]);
  const r = c.runs()[3];
  assert.equal(r.resume, "");
  assert.match(r.prompt, /\[Usuario\]: uno/);
  assert.doesNotMatch(r.prompt, /secreto/);
});

test("no se edita lo que escribió el planner, y sin CLI no se borra nada", async (t) => {
  const c = chatDe(t);
  c.chat.sendMessage(c.id, { text: "aviso", from: "planner" }); await c.quieto(1);
  assert.throws(() => c.chat.resendMessage(c.id, { messageId: c.get().messages[0].id, text: "x" }), /Solo puedes editar tus mensajes/);
  c.di("uno"); await c.quieto(2);
  c.chat.updateAgent(c.id, { cli: "otro" });
  assert.throws(() => c.chat.resendMessage(c.id, { messageId: c.get().messages[2].id, text: "x" }), /no encontrado/);
  assert.equal(c.get().messages.length, 4);
});

test("al reiniciar el servidor la cola queda en pausa, no se envía sola ni se pierde", async (t) => {
  const c = chatDe(t);
  c.di("uno"); await c.quieto(1);
  const d = c.chat.readChats(); Object.assign(d.agents[0], { status: "running", queue: [{ id: "q1", text: "dos" }] });
  fs.writeFileSync(c.chat.CHATS_FILE, JSON.stringify(d));
  assert.deepEqual([c.get().status, c.get().queueHold, c.cola()], ["idle", "restart", ["dos"]]);
  c.chat.sendQueuedNow(c.id); await c.quieto(2);
  assert.deepEqual(c.mios(), ["uno", "dos"]);
});

});
