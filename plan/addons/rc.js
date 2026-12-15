// Remote Control es opcional. Planner no instala ni inicia el proxy.
const { execFile } = require("child_process");
const paired = require("./pair");
const path = require("path");
const fs = require("fs");
const os = require("os");

function bridge(request) {
  return new Promise((resolve, reject) => {
    const child = execFile("python3", ["-I", "-B", path.join(__dirname, "rc.py")],
      { timeout: request.op === "detect" ? 6000 : 75000, maxBuffer: 4e6 },
      (err, stdout) => {
        if (err) return reject(err);
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
      });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

let detection, expires = 0, busy = false;
function available() {
  if (Date.now() >= expires) {
    expires = Date.now() + 15000;
    const installed = fs.existsSync(path.join(os.homedir(), ".local/share/remote-control/remote_control/devlocal.py"));
    detection = installed ? bridge({op:"detect"}).then(x => x.available, () => false) : Promise.resolve(false);
  }
  return detection;
}

module.exports = async function handle(req, res, { send, readBody, PORT }) {
  const reply = (code, data) => send(res, code, JSON.stringify(data), "application/json");
  const enabled = await available();
  if (req.url === "/api/addons/rc" && req.method === "GET") return reply(200, { available: enabled, port: PORT });
  if (!enabled) return reply(404, { error: "Remote Control no está disponible." });
  const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)
    && ["localhost", "127.0.0.1", "[::1]"].some(host => req.headers.host === host + ":" + PORT)
    && !req.headers["x-forwarded-for"] && !req.headers.forwarded && !req.headers["x-forwarded-host"];
  if (req.headers["x-planner-addon"] !== "rc" || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin"))
    return reply(403, { error: "Solicitud no permitida." });
  const locked = () => reply(401, {error:req.headers["x-rc-key"] ? "Código incorrecto o caducado." : "Vincula este navegador para ver y gestionar los entornos."});
  const authorized = paired(req,res);
  if (!local && !authorized) return locked();
  let input = {op:"list"};
  if (req.method === "POST") {
    try { input = JSON.parse(await readBody(req, 2048)); } catch { input = null; }
    if (!input || !["share","stop","tunnel"].includes(input.op) || !Number.isInteger(input.port) ||
        input.port < 1 || input.port > 65535 || (input.op !== "stop" && typeof input.on !== "boolean"))
      return reply(400, {error:"Acción no válida."});
  } else if (req.method !== "GET") return reply(405, {});
  if (busy) return reply(409, {error:"Hay otra operación en curso. Vuelve a intentarlo."});
  busy = true;
  try {
    const data = await bridge({ ...input, planner:PORT, authorized });
    if (data.locked) return locked();
    if (!data.items) return reply(409, {error:data.error || "Remote Control se desconectó."});
    const items = data.items.map(({port,name,web,share,down,addr,dev}) =>
      ({port,name,dev,web:web && {framework:web.framework,title:web.title},share,down,addr}));
    reply(200, {items, proxy:data.proxy});
  } catch { reply(503, {error:"No se pudo consultar Remote Control."}); }
  finally { busy = false; }
};
