// El código de un solo uso se crea desde la terminal del proyecto, nunca en el registro del servidor.
const fs = require("fs");
const path = require("path");
const os = require("os");
const {randomBytes, createHash, createHmac, timingSafeEqual} = require("crypto");
const project = createHash("sha256").update(__dirname).digest("hex").slice(0,16);
const dir = path.join(os.homedir(), ".cache", "planner", project);
const pinFile = path.join(dir, "pair");
const secretFile = path.join(dir, "secret");
const lifetime = 30 * 86400;
const name = "planner_rc_" + project;
if (require.main === module) {
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, randomBytes(32), {mode:0o600,flag:"wx"});
  const code = randomBytes(6).toString("hex");
  fs.writeFileSync(pinFile, code, {mode:0o600});
  console.log("Código de Entornos locales (5 minutos):", code);
}
function sign(expiry) {
  return createHmac("sha256", fs.readFileSync(secretFile)).update(expiry).digest("hex");
}
function equal(a,b) {
  const bytes = Buffer.from(a);
  return bytes.length === Buffer.byteLength(b) && timingSafeEqual(bytes, Buffer.from(b));
}
module.exports = function paired(req,res) {
  const now = Date.now();
  const cookie = (req.headers.cookie || "").split(/; */).find(x => x.startsWith(name+"="));
  try {
    if (cookie) {
      const [expiry,mac] = cookie.slice(name.length+1).split(".");
      if (Number(expiry)>now && mac && equal(mac,sign(expiry))) return true;
    }
    const code = req.headers["x-rc-key"];
    if (!code || !/^[a-f0-9]{12}$/.test(code) || now-fs.statSync(pinFile).mtimeMs>300000 ||
        !equal(code,fs.readFileSync(pinFile,"utf8"))) return false;
    fs.unlinkSync(pinFile);
    const end = String(now + lifetime*1000);
    res.setHeader("Set-Cookie", name+"="+end+"."+sign(end)+"; HttpOnly; Secure; SameSite=Strict; Path=/api/addons/rc; Max-Age="+lifetime);
    return true;
  } catch { return false; }
};
