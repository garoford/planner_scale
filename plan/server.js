// Planner: planificador visual + consola en vivo de colmena. Sin dependencias: node server.js
// Sirve index.html y guarda el plan en data/plan.json (legible y editable por agentes).
// - GET/PUT /api/plan con ETag y lock atómico: nadie pisa a nadie.
// - GET /api/swarm, POST /api/swarm/*: estado de CLIs, cuotas, muro board.jsonl y arranque/parada de colmena.
// - GET /api/events (SSE): avisa a la página cuando cambian plan.json, runners.json, board.jsonl o swarm.json.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { migrate } = require("./migrate");
const { FILES, FILE_TYPES, MAX_FILE, fileName } = require("./files");
const {
  DATA_DIR, PLAN_FILE, BOARD_KINDS,
  withLock, readPlanRaw, writePlanAtomic,
  appendBoard, readBoard, activeHolds, readSwarmState,
} = require("./store");
const runners = require("./runners");

const PORT = Number(process.env.PORT) || 5171;
const ROOT = __dirname;

const tag = (txt) => '"' + crypto.createHash("sha1").update(txt).digest("hex").slice(0, 16) + '"';
const upgradeFile = () => {
  const txt = readPlanRaw(); if (txt == null) return;
  try {
    const obj = JSON.parse(txt);
    if (migrate(obj)) withLock(() => writePlanAtomic(obj));
  } catch {}
};

const send = (res, code, body, type = "text/plain; charset=utf-8", extra = {}) => {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", ...extra });
  res.end(body);
};

const readBody = (req, limit = 5e6) => new Promise((resolve, reject) => {
  let body = "";
  req.on("data", (c) => { body += c; if (body.length > limit) { req.destroy(); reject(new Error("Cuerpo demasiado grande")); } });
  req.on("end", () => resolve(body));
  req.on("error", reject);
});

/* Aviso en vivo de cambios en plan.json y archivos de colmena */
const clients = new Set();
let lastTag = null, watchPlanT = null, watchSwarmT = null;
const broadcastPlan = () => {
  const txt = readPlanRaw(); if (txt == null) return;
  const t = tag(txt); if (t === lastTag) return; lastTag = t;
  for (const res of clients) res.write(`data: ${t}\n\n`);
};
const broadcastSwarm = () => {
  const stamp = Date.now().toString(36);
  for (const res of clients) res.write(`event: swarm\ndata: ${stamp}\n\n`);
};

fs.mkdirSync(DATA_DIR, { recursive: true });
upgradeFile();
lastTag = (readPlanRaw() && tag(readPlanRaw())) || null;
fs.watch(DATA_DIR, (_, file) => {
  const f = String(file || "");
  if (!f || f.startsWith("plan.json")) {
    clearTimeout(watchPlanT); watchPlanT = setTimeout(broadcastPlan, 60);
  }
  if (!f || f.startsWith("runners.json") || f.startsWith("board.jsonl") || f.startsWith("swarm.json")) {
    clearTimeout(watchSwarmT); watchSwarmT = setTimeout(broadcastSwarm, 80);
  }
});
setInterval(() => { for (const res of clients) res.write(": ping\n\n"); }, 25000);

function swarmPayload() {
  return {
    runners: runners.readRunners(),
    board: readBoard({ limit: 80 }),
    holds: activeHolds(),
    state: readSwarmState(),
  };
}

http
  .createServer(async (req, res) => {
    const url = req.url.split("?")[0];

    if (url === "/api/plan" && req.method === "GET") {
      upgradeFile();
      const txt = readPlanRaw();
      return txt == null ? send(res, 404, "{}", "application/json") : send(res, 200, txt, "application/json", { ETag: tag(txt) });
    }

    if (url === "/api/plan" && req.method === "PUT") {
      try {
        const body = await readBody(req);
        let obj;
        try { obj = JSON.parse(body); migrate(obj); } catch { return send(res, 400, "JSON inválido"); }
        const cols = Array.isArray(obj.columns) ? new Set(obj.columns.map((c) => c && c.id)) : null;
        const bad = !cols || !cols.size || !Array.isArray(obj.cards) || !Array.isArray(obj.flows || []) || !Array.isArray(obj.decisions)
          || obj.cards.some((c) => !c || !c.id || !cols.has(c.col));
        if (bad) return send(res, 400, "Plan con estructura inválida; no se guarda.");

        const ifMatch = req.headers["if-match"];
        const out = withLock(() => {
          const cur = readPlanRaw();
          if (cur != null && ifMatch && ifMatch !== tag(cur)) {
            return { conflict: true, etag: tag(cur), plan: JSON.parse(cur) };
          }
          const json = writePlanAtomic(obj);
          return { conflict: false, etag: tag(json) };
        });
        if (out.conflict) return send(res, 409, JSON.stringify({ etag: out.etag, plan: out.plan }), "application/json");
        lastTag = out.etag;
        for (const c of clients) c.write(`data: ${lastTag}\n\n`);
        return send(res, 200, JSON.stringify({ etag: lastTag }), "application/json");
      } catch (err) {
        return send(res, 500, err.message || "Error al guardar");
      }
    }

    /* ---------- API Colmena ---------- */
    if (url === "/api/swarm" && req.method === "GET") {
      return send(res, 200, JSON.stringify(swarmPayload()), "application/json");
    }

    if (url === "/api/swarm/scan" && req.method === "POST") {
      try {
        await runners.scan();
        broadcastSwarm();
        return send(res, 200, JSON.stringify(swarmPayload()), "application/json");
      } catch (err) {
        return send(res, 500, err.message || "No se pudo escanear");
      }
    }

    if (url === "/api/swarm/tiers" && req.method === "PUT") {
      try {
        const data = JSON.parse(await readBody(req, 5e5));
        runners.setAllTiers(data || {});
        broadcastSwarm();
        return send(res, 200, JSON.stringify(swarmPayload()), "application/json");
      } catch (err) {
        return send(res, 400, err.message || "Tiers inválidos");
      }
    }

    if (url === "/api/swarm/ready" && req.method === "POST") {
      try {
        const data = JSON.parse(await readBody(req, 1e5));
        if (!data?.spec) return send(res, 400, "Falta spec");
        runners.markReady(data.spec);
        broadcastSwarm();
        return send(res, 200, JSON.stringify(swarmPayload()), "application/json");
      } catch (err) {
        return send(res, 400, err.message || "Error al reactivar runner");
      }
    }

    if (url === "/api/swarm/post" && req.method === "POST") {
      try {
        const data = JSON.parse(await readBody(req, 1e5));
        const kind = BOARD_KINDS.has(data?.kind) ? data.kind : "info";
        const msg = String(data?.msg || "").trim();
        if (!msg && kind !== "unhold") return send(res, 400, "Escribe un mensaje");
        appendBoard({ kind, card: String(data?.card || "").trim(), agent: "usuario", msg: msg || "Hold liberado" });
        broadcastSwarm();
        return send(res, 200, JSON.stringify(swarmPayload()), "application/json");
      } catch (err) {
        return send(res, 400, err.message || "No se pudo publicar");
      }
    }

    if (url === "/api/swarm/start" && req.method === "POST") {
      try {
        const st = readSwarmState();
        if (st.running) return send(res, 409, "La colmena ya está en ejecución.");
        const r = runners.readRunners();
        if (!r.classified) return send(res, 400, "Clasifica primero al menos un modelo en alto, medio o bajo.");
        const opts = JSON.parse((await readBody(req, 1e5)) || "{}");
        const args = [path.join(ROOT, "swarm.js")];
        if (opts.plan) args.push("--plan", String(opts.plan));
        if (opts.maxParallel) args.push("--max", String(opts.maxParallel));
        if (opts.timeoutMin) args.push("--timeout", String(opts.timeoutMin));
        if (opts.testCmd) args.push("--test", String(opts.testCmd));
        if (opts.allowUnscoped) args.push("--allow-unscoped");
        const child = spawn(process.execPath, args, { cwd: path.resolve(ROOT, ".."), detached: true, stdio: "ignore" });
        child.unref();
        setTimeout(broadcastSwarm, 250);
        return send(res, 202, JSON.stringify({ started: true, pid: child.pid }), "application/json");
      } catch (err) {
        return send(res, 500, err.message || "No se pudo iniciar la colmena");
      }
    }

    if (url === "/api/swarm/stop" && req.method === "POST") {
      const st = readSwarmState();
      if (!st.running || !st.pid) return send(res, 200, JSON.stringify({ stopped: true }), "application/json");
      try { process.kill(st.pid, "SIGTERM"); } catch {}
      setTimeout(broadcastSwarm, 300);
      return send(res, 200, JSON.stringify({ stopped: true }), "application/json");
    }

    if (url === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(`data: ${lastTag}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    if (url === "/" || url === "/index.html") {
      fs.readFile(path.join(ROOT, "index.html"), (err, buf) =>
        err ? send(res, 500, "Falta index.html") : send(res, 200, buf, "text/html; charset=utf-8")
      );
      return;
    }

    /* Adjuntos de las tarjetas: data/files/<nombre> */
    const fm = url.match(/^\/files\/([\w.-]+)$/);
    if (fm && req.method === "GET") {
      const type = FILE_TYPES[path.extname(fm[1]).slice(1).toLowerCase()];
      if (!type) return send(res, 404, "No encontrado");
      fs.readFile(path.join(FILES, fm[1]), (err, buf) => {
        if (err) return send(res, 404, "No encontrado");
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
        res.end(buf);
      });
      return;
    }
    if (url === "/api/files" && req.method === "POST") {
      const orig = decodeURIComponent((req.url.split("?")[1] || "").replace(/^name=/, "")) || "captura.png";
      const ext = path.extname(orig).slice(1).toLowerCase() || (req.headers["content-type"] || "").split("/")[1];
      if (!FILE_TYPES[ext]) return send(res, 415, "Solo imágenes (png, jpg, gif, webp, avif) o PDF.");
      const chunks = []; let size = 0, tooBig = false;
      req.on("data", (c) => { size += c.length; if (size > MAX_FILE) { tooBig = true; chunks.length = 0; } else if (!tooBig) chunks.push(c); });
      req.on("end", () => {
        if (tooBig) return send(res, 413, "Archivo demasiado grande (máx. 20 MB).");
        const file = fileName(orig, ext);
        fs.mkdirSync(FILES, { recursive: true });
        fs.writeFileSync(path.join(FILES, file), Buffer.concat(chunks));
        send(res, 200, JSON.stringify({ file, name: path.basename(orig) }), "application/json");
      });
      return;
    }
    if (fm && req.method === "DELETE") {
      fs.rm(path.join(FILES, fm[1]), { force: true }, () => send(res, 204, ""));
      return;
    }

    const m = url.match(/^\/vendor\/([\w.-]+\.(js|woff2))$/);
    if (m) {
      fs.readFile(path.join(ROOT, "vendor", m[1]), (err, buf) => {
        if (err) return send(res, 404, "No encontrado");
        const type = m[2] === "js" ? "text/javascript; charset=utf-8" : "font/woff2";
        res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=31536000, immutable" });
        res.end(buf);
      });
      return;
    }

    send(res, 404, "No encontrado");
  })
  .listen(PORT, () => console.log(`Planner → http://localhost:${PORT}`));
