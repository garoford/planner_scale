// Adjuntos de las tarjetas: se guardan en data/files/ y la tarjeta los lista en `files`.
// Lo usan server.js (subidas desde la página) y cli.js (adjuntar desde un agente).
const path = require("path");

const FILES = path.join(__dirname, "data", "files");
// Sin SVG: puede llevar scripts y se serviría desde el mismo origen que la página.
const FILE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", pdf: "application/pdf" };
const MAX_FILE = 20 * 1024 * 1024;

const slug = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "archivo";
// Nombre único y seguro en disco: <marca de tiempo>-<nombre>.<ext>
const fileName = (orig, ext) => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}-${slug(path.basename(orig, path.extname(orig)))}.${ext}`;

module.exports = { FILES, FILE_TYPES, MAX_FILE, fileName };
