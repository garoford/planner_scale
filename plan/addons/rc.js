// Remote Control es opcional. Planner no instala ni inicia el proxy.
const { execFile } = require("child_process");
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
    detection = installed ? bridge({op:"detect"}).catch(() => ({})) : Promise.resolve({});
  }
  return detection;
}

module.exports = async function handle(req, res, { send, readBody, PORT }) {
  const reply = (code, data) => send(res, code, JSON.stringify(data), "application/json");
  const {available:enabled, base} = await available();
  if (req.url === "/api/addons/rc" && req.method === "GET") return reply(200, { available: !!enabled, base, port: PORT });
  if (!enabled) return reply(404, { error: "Remote Control no está disponible." });
  const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)
    && ["localhost", "127.0.0.1", "[::1]"].some(host => req.headers.host === host + ":" + PORT)
    && !req.headers["x-forwarded-for"] && !req.headers.forwarded && !req.headers["x-forwarded-host"];
  if (req.headers["x-planner-addon"] !== "rc" || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin"))
    return reply(403, { error: "Solicitud no permitida." });
  const locked = () => reply(403, {error:"Abre Planner desde Remote Control o en http://127.0.0.1:" + PORT});
  if (!local) return locked();
  // El proxy de RC siempre reescribe Host a localhost, nunca a la IP literal.
  const direct = req.headers.host === "127.0.0.1:" + PORT;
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
    const data = await bridge({ ...input, planner:PORT, direct });
    if (data.locked) return locked();
    if (!data.items) return reply(409, {error:data.error || "Remote Control se desconectó."});
    const items = data.items.map(({port,name,web,share,slug,down,addr,addrs,dev,process:proc,cwd,container}) =>
      ({port,name,dev,web:web && {framework:web.framework,title:web.title},share,slug:slug || "",down:!!down,addr,addrs:addrs || (addr ? [addr] : []),process:proc || "",cwd:cwd || "",container:container || ""}));
    reply(200, {items, proxy:data.proxy, aliases:data.aliases || [], subdomains:!!data.subdomains});
  } catch { reply(503, {error:"No se pudo consultar Remote Control."}); }
  finally { busy = false; }
};
