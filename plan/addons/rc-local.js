const api = "/api/addons/rc";
const dialog = $("#rc-dialog"), list = $("#rc-list"), message = $("#rc-status");
const refresh = $("#rc-refresh");
const localhost = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
let rcOrigin = "", plannerPort, proxyPort, busy = false, items = [];
// En la ruta autenticada /p/ de RC se usa la sesión del propio panel.
const native = new URLSearchParams(location.search).has("rc-dev");
export const rcLocal = {
  id: "rc-local", name: "RC Entornos locales", unavailable: "Remote Control no detectado",
  button: $("#rc-open"), dialog,
  async detect() {
    const response = await fetch(api, {cache:"no-store"});
    if (!response.ok) return false;
    const info = await response.json();
    plannerPort = info.port;
    rcOrigin = info.base && location.protocol === "https:" && location.host.endsWith("." + info.base)
      ? "https://" + info.base : "";
    return info.available === true;
  },
  open() { if (!busy) { list.replaceChildren(); summary.hidden = true; load(); } }
};

function address(link) {
  if (typeof link !== "string") return "";
  if (/^https?:\/\//i.test(link)) return link;
  if (/^\/p\/[a-z0-9-]+\/$/.test(link)) {
    if (rcOrigin || native) return (rcOrigin || location.origin) + link;
    if (localhost && proxyPort) return "http://localhost:" + proxyPort + link;
  }
  return "";
}
function linkButtons(url, label) {
  if (!url) return "";
  return `<a class="btn sm ghost" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label} ↗</a>
    <button class="btn sm ghost" data-copy-url="${esc(url)}">Copiar enlace</button>`;
}
const summary = $("#rc-summary"), all = $("#rc-all");
all.onchange = renderList;
function draw(data) {
  proxyPort = data.proxy;
  items = data.items;
  renderList();
}
function renderList() {
  const dev = items.filter(x => x.web && x.dev);
  const other = items.filter(x => x.web && !x.dev);
  const published = items.filter(x => x.share);
  const offline = published.filter(x => !x.web);
  const rest = items.filter(x => !x.web && !x.share);
  summary.hidden = false;
  $("span", summary).textContent = dev.length + " de desarrollo · " + other.length + " web más · " + published.length + " publicados";
  const group = (title, rows) => rows.length ? `<h3>${title}</h3>` + rows.map(row).join("") : "";
  list.innerHTML = group("Desarrollo", dev.concat(offline)) + group("Otros servicios web", other)
    + (all.checked ? group("Sin web", rest) : "");
  if (!items.length) message.textContent = "No hay entornos locales.";
}
function row(item) {
    const {web, port, share, name} = item;
    const here = port === plannerPort;
    const meta = [web?.framework, web?.title !== name && web?.title, !web && (share ? "Sin conexión" : "Sin web"),
      here && "Este Planner", share && (share.alive === false ? "Túnel inactivo" : "Publicado")].filter(Boolean);
    const local = localhost && web && !here ? location.protocol + "//" + location.hostname + ":" + port + "/" : "";
    const url = address(share?.link);
    return `<article class="env-row" data-port="${port}">
      <strong>${esc(name)}</strong> · <code>:${port}</code>
      <div class="env-meta">${esc(meta.join(" · "))}</div>
      ${web || share ? `<div class="env-actions">
        ${linkButtons(url || local, url ? "Abrir publicación" : "Abrir local")}
        ${linkButtons(address(share?.cf?.link), "Abrir túnel")}
        <button class="btn sm" data-op="share">${share ? "Dejar de publicar" : "Publicar"}</button>
        ${share?.kind === "sub" ? `<button class="btn sm ghost" data-op="tunnel">${share.cf ? "Cerrar túnel" : "Crear túnel"}</button>` : ""}
        ${!here && web ? '<button class="btn sm ghost" data-op="stop">Detener</button>' : ""}
      </div>` : ""}
      ${share?.note ? `<div class="env-meta">${esc(share.note)}</div>` : ""}
    </article>`;

}

async function load(action) {
  if (busy) return;
  busy = true;
  refresh.disabled = list.inert = true;
  message.textContent = action ? "Aplicando cambios…" : "Consultando entornos…";
  try {
    const endpoint = rcOrigin ? rcOrigin + "/rc-planner-local" : native ? "/rc-local?fresh=1" : api + "/environments";
    const headers = native && !rcOrigin ? {} : {"X-Planner-Addon":"rc"};
    if (action) headers["Content-Type"] = "application/json";
    const res = await fetch(endpoint, {
      credentials: "include", redirect: "error",
      method: action ? "POST" : "GET", cache:"no-store", headers,
      body: action ? JSON.stringify(action) : undefined
    });
    if (res.status === 401 && rcOrigin) {
      items = [];
      list.replaceChildren();
      summary.hidden = true;
      const link = document.createElement("a");
      link.href = rcOrigin;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = "btn sm";
      link.textContent = "Abrir Remote Control";
      message.replaceChildren("Inicia sesión en RC para ver los entornos. ", link);
      return;
    }
    const data = await res.json();
    if (!res.ok || data.error || !Array.isArray(data.items))
      throw new Error(data.error || "No se pudo actualizar la lista.");
    message.textContent = "";
    draw(data);
  } catch (err) {
    message.textContent = rcOrigin && err instanceof TypeError
      ? "No se pudo conectar. Comprueba que Remote Control esté actualizado y activo."
      : err instanceof SyntaxError ? "Remote Control no respondió." : err.message;
  } finally {
    busy = false;
    refresh.disabled = list.inert = false;
  }
}
refresh.onclick = () => load();
window.addEventListener("focus", () => {
  if (dialog.open && message.querySelector("a")) load();
});
list.onclick = async e => {
  const btn = e.target.closest("button");
  if (!btn || busy) return;
  if (btn.dataset.copyUrl) {
    try { await navigator.clipboard.writeText(btn.dataset.copyUrl); message.textContent = "Enlace copiado."; }
    catch { message.textContent = btn.dataset.copyUrl; }
    return;
  }
  const port = Number(btn.closest("[data-port]").dataset.port);
  const entry = items.find(x => x.port === port);
  const op = btn.dataset.op;
  const on = op === "share" ? !entry.share : !entry.share?.cf;
  const warning = op === "stop" ? "Se cerrará el servicio y su publicación." :
    on ? "El servicio podría quedar accesible públicamente sin contraseña." : "El enlace dejará de funcionar.";
  if (!confirm("¿" + btn.textContent + " " + entry.name + " (:" + port + ")?\n" + warning)) return;
  await load({op, port, on, addr:entry.addr, label:entry.name});
};
