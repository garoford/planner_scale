// Arranque local en segundo plano para el instalador. No depende del directorio de trabajo.
const fs = require("fs");
const path = require("path");
const http = require("http");
const net = require("net");
const { fork } = require("child_process");
const id = require("crypto").createHash("sha256").update(__dirname).digest("hex");
const logs = path.join(__dirname, "data", "logs");
const history = path.join(logs, "install.jsonl");
const host = "127.0.0.1";
const first = Number(process.env.PLANNER_PORT || 5171);
const valid = port => Number.isInteger(port) && port > 0 && port <= 65535;
const url = port => "http://localhost:" + port;

function isOurs(port) {
  return new Promise(resolve => {
    const req = http.get({host, port, path:"/api/instance", agent:false}, res => {
      let body = "";
      res.on("data", buf => { if (body.length < 128) body += buf; });
      res.on("end", () => resolve(res.statusCode === 200 && body === id));
      res.on("error", () => resolve(false));
    });
    const timer = setTimeout(() => req.destroy(), 900);
    req.on("close", () => clearTimeout(timer));
    req.on("error", () => resolve(false));
  });
}
function free(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", e => ["EADDRINUSE","EACCES"].includes(e.code) ? resolve(false) : reject(e));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}
function launch(port) {
  return new Promise((resolve, reject) => {
    const log = fs.openSync(path.join(logs, "server.log"), "a", 0o600);
    const child = fork(path.join(__dirname, "server.js"), ["--local"], {
      detached:true, stdio:["ignore", log, log, "ipc"], env:{...process.env, PORT:String(port)}
    });
    fs.closeSync(log);
    const timer = setTimeout(() => { child.kill(); reject(new Error("El servidor tardó demasiado en responder.")); }, 12000);
    child.once("error", err => { clearTimeout(timer); reject(err); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error("El servidor se cerró durante el arranque.")); });
    child.once("message", async msg => {
      if (msg !== "ready") return;
      const ready = await isOurs(port);
      clearTimeout(timer);
      if (!ready) { child.kill(); reject(new Error("No se pudo comprobar la conexión.")); return; }
      child.disconnect();
      child.unref();
      resolve(child.pid);
    });
  });
}

async function main() {
  if (!valid(first)) throw new Error("PLANNER_PORT debe estar entre 1 y 65535.");
  fs.mkdirSync(logs, {recursive:true});
  const past = [];
  if (fs.existsSync(history)) {
    for (const line of fs.readFileSync(history, "utf8").split("\n").filter(Boolean)) {
      try {
        const entry = JSON.parse(line);
        if (valid(entry.port) && Number.isFinite(Date.parse(entry.time))) past.push(entry);
      } catch { /* Ignora una línea incompleta. */ }
    }
  }
  const last = past.at(-1);
  let port = last?.port || first, pid;
  let reused = await isOurs(port);
  if (!reused) {
    port = first;
    while (port <= 65535 && port < first + 100 && !(await free(port))) {
      if (await isOurs(port)) { reused = true; break; }
      port++;
    }
    if (!valid(port) || port >= first + 100) throw new Error("No se encontró un puerto libre. Prueba otro PLANNER_PORT.");
    if (!reused) pid = await launch(port);
  }
  const entry = { time:new Date().toISOString(), port, reused };
  fs.appendFileSync(history, JSON.stringify(entry) + "\n");
  const color = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
  console.log("\n  Historial de este proyecto");
  for (const row of past.slice(-3)) console.log("  · " + new Date(row.time).toLocaleString("es-PE") + "   " + url(row.port));
  console.log("  " + (color ? "\x1b[1;36m" : "") + "● " + url(port) + (color ? "\x1b[0m" : "") +
    (reused ? "   Ya estaba en ejecución" : "   En ejecución · PID " + pid));
  if (reused) console.log("  Reinicia el proceso si cambió el código del servidor.");
  console.log("  Registro en plan/data/logs/server.log\n");
}
main().catch(err => {
  console.error("  No se pudo iniciar Planner. " + err.message);
  console.error("  Revisa plan/data/logs/server.log o ejecuta node plan/server.js --local");
  process.exitCode = 1;
});
