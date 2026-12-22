#!/usr/bin/env node
// CLI de mentira para probar la orquestación sin gastar cuota. Se hace pasar por «gemini» (-p <prompt>).
// Cada tarjeta dice en sus notas qué hacer: FAKE {"files":["src/a"],"hold":1,"ampliar":"src/z",…}
//   files     archivos que escribe (añade una línea por ejecución)   mark   false: no marca sus pasos
//   hold      pausa en su ejecución número N, tras escribir          relevo pide relevo en su ejecución N
//   ampliar   pide esa ruta antes de seguir                          skip   true: ni la toca
//   espera    si le niegan «ampliar», pausa con --espera             crash  sale con error en su ejecución N, tras escribir
//   mute      segundos en silencio en su ejecución 1                 writes true: escribe mientras está muda
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const prompt = process.argv[process.argv.indexOf("-p") + 1];
const cli = prompt.match(/node "([^"]*cli\.js)"/)[1];
const plan = (...a) => {
  try { return execFileSync("node", [cli, ...a], { encoding: "utf8", stdio: "pipe" }); }
  catch (e) { return "ERROR " + e.stderr; }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const lead = process.env.PLANNER_CARD;
  const ids = (prompt.split("\n")[0].match(/#c\d+/g) || []).map((x) => x.slice(1));
  const cards = prompt.includes("## Tarjeta #") ? ids : ids.slice(0, 1);
  const logDir = process.env.FAKE_LOG;
  const run = fs.readdirSync(logDir).filter((f) => f.startsWith(lead + ".")).length + 1;
  let seen = [];
  try { seen = execFileSync("git", ["ls-files"], { encoding: "utf8", stdio: "pipe" }).split("\n").filter(Boolean); } catch {} // workspace: la carpeta no es un repo
  const out = { run, pid: process.pid, model: process.env.PLANNER_AGENT, port: process.env.PLANNER_PORT_BASE, seen, prompt, replies: [] };
  const save = () => fs.writeFileSync(path.join(logDir, `${lead}.${run}.json`), JSON.stringify(out));
  save();
  for (const id of cards) {
    const card = JSON.parse(plan("ver", id));
    const o = JSON.parse((card.notes.match(/^FAKE (.*)$/m) || [, "{}"])[1]);
    if (o.skip && run === 1) break;
    if (o.mute && run === 1) for (let i = 0; i < o.mute; i++) {
      if (o.writes) fs.writeFileSync(`${id}-vivo.txt`, String(i));
      await wait(1000);
    }
    if (o.ampliar) { out.replies.push(plan("ampliar", id, o.ampliar, "--por", "prueba")); save(); }
    const denied = o.espera && out.replies.at(-1).startsWith("ERROR");
    for (const f of [...(o.files || []), ...(o.espera && !denied ? [o.ampliar] : [])]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, `${id} ejecución ${run}\n`);
    }
    if (denied) { out.replies.push(plan("hold", id, "Falta tocarlo", "--espera", o.ampliar)); save(); break; }
    if (o.crash === run) process.exit(1);
    if (o.hold === run) { plan("hold", id, "Falta: algo"); break; }
    if (o.relevo === run) { plan("nota", id, "Relevo: falta la segunda mitad"); break; }
    if (o.mark !== false) card.checklist.forEach((_, i) => plan("check", id, String(i + 1)));
  }
})();
