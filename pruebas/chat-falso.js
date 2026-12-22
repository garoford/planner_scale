#!/usr/bin/env node
// Claude de mentira para probar el chat. Anota sus argumentos en FAKE_LOG y responde según la última línea del prompt:
//   lento     no termina hasta que lo detengan        falla     sale con error
//   pregunta  termina con una pregunta                edita     usa una herramienta
//   espera    tarda 0,6 s                             (otra cosa) responde «hecho»
const fs = require("fs");
const args = process.argv.slice(2);
const val = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : "");
const prompt = val("-p"), last = prompt.split("\n").at(-1), resume = val("--resume"), cut = val("--resume-session-at");
const turn = fs.readFileSync(process.env.FAKE_LOG, "utf8").split("\n").length;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ last, prompt, resume, cut, fork: args.includes("--fork-session") }) + "\n");
const session_id = args.includes("--fork-session") || !resume ? "sesion-" + turn : resume;
const out = (o) => console.log(JSON.stringify({ session_id, ...o }));
if (cut === "marca-perdida") { console.error("No message found with message.uuid of: " + cut); process.exit(1); }
out({ type: "system", subtype: "init" });
if (last === "lento") setInterval(() => {}, 1000);
else if (last === "falla") { console.error("se rompió"); process.exit(1); }
else setTimeout(() => {
  if (last === "edita") out({ type: "assistant", uuid: "marca-tool", message: { content: [{ type: "tool_use", id: "t1", name: "Edit", input: {} }] } });
  out({ type: "assistant", uuid: "marca-" + turn, message: { content: [{ type: "text", text: last === "pregunta" ? "Hay dos caminos.\n\n¿Cuál prefieres?\n\n- A\n- B" : "hecho" }] } });
  out({ type: "result", is_error: false, result: "" });
}, last === "espera" ? 600 : 0);
