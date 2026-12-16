const api = "/api/addons/rc";
const dialog = $("#rc-dialog"), list = $("#rc-list"), message = $("#rc-status");
const summary = $("#rc-summary"), refresh = $("#rc-refresh"), allBtn = $("#rc-all");
const localhost = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
// En la ruta autenticada /p/ de RC se usa la sesión del propio panel.
const native = new URLSearchParams(location.search).has("rc-dev");

const OPEN_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2.8h4.2V7M13.2 2.8 7.4 8.6M11.5 9.5v2.8a1 1 0 0 1-1 1H3.7a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const COPY_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10.5 3.6V3.4a1 1 0 0 0-1-1H3.4a1 1 0 0 0-1 1v6.1a1 1 0 0 0 1 1h.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
const TRASH_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.8 4.3h10.4M6.3 4.3V3a.8.8 0 0 1 .8-.8h1.8a.8.8 0 0 1 .8.8v1.3M4.2 4.3l.6 8.4a1 1 0 0 0 1 .9h4.4a1 1 0 0 0 1-.9l.6-8.4M6.7 6.8v4.2M9.3 6.8v4.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CARET_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.2L8 9.8l3.5-3.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const KIND_LABEL = { localhost: "localhost", loopback: "loopback", todas: "todas las redes", red: "red" };
const SHARE_KIND = { sub: "subdominio", tunnel: "túnel propio", path: "ruta" };

let rcOrigin = "", plannerPort, proxyPort, pollTimer = 0, loading = false;
const state = { items: [], aliases: [], subdomains: false, all: false, loaded: false, busy: {}, open: {} };

export const rcLocal = {
  id: "rc-local", name: "RC Entornos locales", unavailable: "Remote Control no detectado",
  button: $("#rc-open"), dialog,
  async detect() {
    const response = await fetch(api, { cache: "no-store" });
    if (!response.ok) return false;
    const info = await response.json();
    plannerPort = info.port;
    rcOrigin = info.base && location.protocol === "https:" && location.host.endsWith("." + info.base)
      ? "https://" + info.base : "";
    return info.available === true;
  },
  open() {
    message.textContent = "";
    renderList();
    load(null, { spin: true });
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (dialog.open && !document.hidden && !Object.keys(state.busy).length) load(null, { silent: true });
    }, 5000);
  },
};

dialog.addEventListener("close", () => {
  clearInterval(pollTimer);
  pollTimer = 0;
});

function address(link) {
  if (typeof link !== "string") return "";
  if (/^https?:\/\//i.test(link)) return link;
  if (/^\/p\/[a-z0-9-]+\/$/.test(link)) {
    if (rcOrigin || native) return (rcOrigin || location.origin) + link;
    if (localhost && proxyPort) return "http://localhost:" + proxyPort + link;
  }
  return "";
}

function localLabel(entry) {
  return (entry.web?.framework && entry.name === entry.process ? entry.web.framework : entry.name) || "";
}

function addrKind(a) {
  if (a === "127.0.0.1" || a === "::1") return "localhost";
  if (a.startsWith("127.")) return "loopback";
  if (a === "0.0.0.0" || a === "::" || a === "*") return "todas";
  return "red";
}

function switchBoxHTML({ op, checked, disabled, label, title, ariaLabel, targetUrl, what }) {
  const href = targetUrl ? address(targetUrl) : "";
  const disBtns = !href ? "disabled" : "";
  return `<div class="rc-local-switchbox">
    <label>
      <button type="button" class="rc-set-toggle rc-local-switch${checked ? " is-on" : ""}" role="switch"
        aria-checked="${checked ? "true" : "false"}" aria-label="${esc(ariaLabel)}" title="${esc(title)}"
        data-op="${esc(op)}" ${disabled ? "disabled" : ""}>
        <span class="rc-set-toggle-track"><span></span></span>
      </button>
      <span>${esc(label)}</span>
    </label>
    <div class="rc-local-linkbtns">
      <button type="button" class="rc-local-icon is-mini" data-copy-url="${esc(href)}" title="${esc("Copiar el link " + what)}" aria-label="${esc("Copiar el link " + what)}" ${disBtns}>${COPY_ICON}</button>
      <button type="button" class="rc-local-icon is-mini" data-open-url="${esc(href)}" title="${esc("Abrir el link " + what + " en otra pestaña")}" aria-label="${esc("Abrir el link " + what)}" ${disBtns}>${OPEN_ICON}</button>
    </div>
  </div>`;
}

function linkLineHTML(chip, cls, target) {
  const href = address(target.link || target.url);
  if (!href) return "";
  const shown = (address(target.url || target.link) || href).replace(/^https?:\/\//i, "");
  return `<div class="rc-local-shared">
    <span class="rc-local-chip ${cls}">${esc(chip)}</span>
    <a class="rc-local-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(shown)}</a>
  </div>`;
}

function rowHTML(entry) {
  const { web, port, share, name, down } = entry;
  const isShared = Boolean(entry.slug || share);
  const cf = share?.cf || null;
  const here = port === plannerPort;
  const busyMode = state.busy[port] || "";
  const isBusy = Boolean(busyMode);
  const opened = Boolean(share && state.open[port]);

  const bits = [];
  if (down) bits.push("no responde ahora");
  if (web?.title && web.title !== name) bits.push(web.title);
  if (entry.process && entry.process !== name) bits.push(entry.process);
  if (entry.cwd) bits.push(entry.cwd);

  const addrList = Array.isArray(entry.addrs) && entry.addrs.length ? entry.addrs : (entry.addr ? [entry.addr] : []);
  const addrsHTML = addrList.map((a) => {
    const k = addrKind(a);
    const txt = k === "todas" ? KIND_LABEL.todas : a.includes(":") ? `[${a}]` : a;
    return `<span class="rc-local-addr is-${k}" title="${esc(KIND_LABEL[k])}">${esc(txt)}</span>`;
  }).join("");

  const notes = [];
  if (share && (share.note || share.alive === false)) {
    notes.push(`<div class="rc-local-note">${esc(share.alive === false ? "Su túnel se cayó: apaga y enciende el switch" : share.note)}</div>`);
  }
  if (cf && cf.alive === false) {
    notes.push('<div class="rc-local-note">El túnel de Cloudflare se cayó: apaga y enciende su switch</div>');
  }
  if (isBusy) {
    const busyMsg = busyMode === "stop" ? "Deteniendo…"
      : busyMode === "cf" ? (cf ? "Cerrando el túnel de Cloudflare…" : "Abriendo un túnel de Cloudflare… (tarda unos segundos)")
      : isShared ? "Despublicando…" : "Publicando… (un túnel propio tarda unos segundos)";
    notes.push(`<div class="rc-local-note is-busy">${esc(busyMsg)}</div>`);
  }

  const what = share?.kind === "path" ? "(pide la contraseña)" : "(entra sin contraseña, solo a este entorno)";
  const showDual = state.subdomains && (!share || share.kind === "sub");
  const shareUrl = share ? (share.link || share.url) : "";
  const cfUrl = cf ? (cf.link || cf.url) : "";

  const actsHTML = showDual
    ? switchBoxHTML({
        op: "share", checked: isShared, disabled: isBusy, label: "Subdominio",
        title: isShared ? "Publicado en el túnel" : web ? "Publicar en el túnel" : "No responde como web: puede no verse bien",
        ariaLabel: (isShared ? "Dejar de publicar " : "Publicar ") + name + " en el túnel",
        targetUrl: shareUrl, what: "del subdominio " + what,
      }) + switchBoxHTML({
        op: "tunnel", checked: Boolean(cf), disabled: isBusy, label: "Cloudflare",
        title: cf ? "Cerrar el túnel de Cloudflare" : "También por un túnel de Cloudflare (por si el subdominio falla)",
        ariaLabel: (cf ? "Cerrar el túnel de Cloudflare de " : "Abrir también un túnel de Cloudflare para ") + name,
        targetUrl: cfUrl, what: "de Cloudflare " + what,
      })
    : switchBoxHTML({
        op: "share", checked: isShared, disabled: isBusy,
        label: share ? (SHARE_KIND[share.kind] || "Publicado") : "Publicar",
        title: isShared ? "Publicado en el túnel" : web ? "Publicar en el túnel" : "No responde como web: puede no verse bien",
        ariaLabel: (isShared ? "Dejar de publicar " : "Publicar ") + name + " en el túnel",
        targetUrl: shareUrl, what,
      });

  const canStop = !here && (Boolean(web) || Boolean(down));
  return `<article class="rc-local-row${isShared ? " is-on" : ""}${down ? " is-down" : ""}" data-port="${port}">
    <div class="rc-local-info">
      <div class="rc-local-top">
        <span class="rc-local-name">${esc(name)}</span>
        ${web?.framework ? `<span class="rc-local-chip is-fw">${esc(web.framework)}</span>` : ""}
        ${entry.container ? '<span class="rc-local-chip">contenedor</span>' : ""}
        ${here ? '<span class="rc-local-chip">Este Planner</span>' : ""}
        <span class="rc-local-port">:${port}</span>
        <span class="rc-local-tools">
          ${share ? `<button type="button" class="rc-local-icon is-mini rc-local-fold${opened ? " is-open" : ""}" data-fold="${port}" aria-expanded="${opened ? "true" : "false"}" title="${opened ? "Ocultar los links" : "Ver los links"}" aria-label="${opened ? "Ocultar los links" : "Ver los links"}">${CARET_ICON}</button>` : ""}
          ${canStop ? `<button type="button" class="rc-local-icon is-mini is-danger" data-op="stop" title="${down ? "Quitar" : "Detener este entorno"}" aria-label="${down ? "Quitar " + esc(name) : "Detener " + esc(name)}" ${isBusy ? "disabled" : ""}>${TRASH_ICON}</button>` : ""}
        </span>
      </div>
      ${bits.length ? `<div class="rc-local-meta" title="${esc(bits.join(" · "))}">${esc(bits.join(" · "))}</div>` : ""}
      ${addrsHTML ? `<div class="rc-local-addrs">${addrsHTML}</div>` : ""}
      ${opened ? linkLineHTML(SHARE_KIND[share.kind] || share.kind, "is-" + share.kind, share) + (cf ? linkLineHTML("cloudflare", "is-tunnel", cf) : "") : ""}
      ${notes.join("")}
    </div>
    <div class="rc-local-acts">${actsHTML}</div>
  </article>`;
}

function renderList() {
  const items = state.items;
  const dev = items.filter((e) => e.web && e.dev);
  const webOther = items.filter((e) => e.web && !e.dev);
  const rest = items.filter((e) => !e.web);
  const shared = items.filter((e) => e.slug || e.share).length;

  summary.textContent = !state.loaded
    ? "Buscando…"
    : `${dev.length} de desarrollo · ${webOther.length} web más${shared ? ` · ${shared} publicado${shared === 1 ? "" : "s"}` : ""}`;

  const scroll = list.scrollTop;
  const section = (label, rows) => rows.length ? `<div class="rc-local-section">${esc(label)}</div>` + rows.map(rowHTML).join("") : "";
  const pinned = rest.filter((e) => e.slug || e.share);
  const parts = [section("Desarrollo", dev.concat(pinned))];

  if (state.all) {
    parts.push(section("Otros servicios web", webOther));
    parts.push(section("Sin web", rest.filter((e) => !e.slug && !e.share)));
  } else if (webOther.length + rest.length) {
    parts.push(`<button type="button" class="rc-local-more" data-show-all>+ ${webOther.length + rest.length} puertos más (sistema, bases de datos…)</button>`);
  }

  if (state.loaded && !dev.length && !pinned.length) {
    parts.unshift('<div class="rc-local-empty">Ningún servidor de desarrollo corriendo. Levanta uno (npm run dev, php artisan serve…) y aparece aquí.</div>');
  }
  if (state.aliases.length && state.all) {
    parts.push(`<div class="rc-local-aliases">Nombres locales en /etc/hosts: ${esc(state.aliases.join(", "))}</div>`);
  }

  list.innerHTML = parts.join("");
  list.scrollTop = scroll;
}

function notify(txt) {
  if (typeof window.toast === "function") window.toast(txt);
  else message.textContent = txt;
}

async function copyLink(url, fresh = false) {
  const href = address(url);
  if (!href) return;
  try {
    await navigator.clipboard.writeText(href);
    notify(fresh ? "Publicado · link copiado" : "Link copiado");
  } catch {
    notify(fresh ? "Publicado en " + href : href);
  }
}

async function load(action = null, { spin = false, silent = false } = {}) {
  if (loading && !action) return;
  loading = true;
  if (spin) refresh.classList.add("is-spin");
  if (!silent && !action) message.textContent = "";
  try {
    const endpoint = rcOrigin ? rcOrigin + "/rc-planner-local" : native ? "/rc-local?fresh=1" : api + "/environments";
    const headers = native && !rcOrigin ? {} : { "X-Planner-Addon": "rc" };
    if (action) headers["Content-Type"] = "application/json";
    const res = await fetch(endpoint, {
      credentials: "include", redirect: "error",
      method: action ? "POST" : "GET", cache: "no-store", headers,
      body: action ? JSON.stringify(action) : undefined,
    });
    if (res.status === 401 && rcOrigin) {
      state.items = [];
      state.loaded = true;
      renderList();
      const link = document.createElement("a");
      link.href = rcOrigin;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.className = "btn sm";
      link.textContent = "Abrir Remote Control";
      message.replaceChildren("Inicia sesión en RC para ver los entornos. ", link);
      return null;
    }
    const data = await res.json();
    if (!res.ok || data.error || !Array.isArray(data.items))
      throw new Error(data.error || "No se pudo actualizar la lista.");
    message.textContent = "";
    proxyPort = data.proxy;
    state.items = data.items;
    state.aliases = data.aliases || [];
    state.subdomains = Boolean(data.subdomains || data.items.some((x) => x.share?.kind === "sub"));
    state.loaded = true;
    renderList();
    return data;
  } catch (err) {
    if (!silent) {
      message.textContent = rcOrigin && err instanceof TypeError
        ? "No se pudo conectar. Comprueba que Remote Control esté actualizado y activo."
        : err instanceof SyntaxError ? "Remote Control no respondió." : err.message;
    }
    return null;
  } finally {
    loading = false;
    refresh.classList.remove("is-spin");
  }
}

allBtn.onclick = () => {
  state.all = !state.all;
  allBtn.classList.toggle("is-on", state.all);
  allBtn.setAttribute("aria-checked", state.all ? "true" : "false");
  renderList();
};
refresh.onclick = () => load(null, { spin: true });
window.addEventListener("focus", () => {
  if (dialog.open && message.querySelector("a")) load(null, { spin: true });
});

list.onclick = async (e) => {
  const more = e.target.closest("[data-show-all]");
  if (more) { allBtn.click(); return; }

  const fold = e.target.closest("[data-fold]");
  if (fold) {
    const p = Number(fold.dataset.fold);
    if (state.open[p]) delete state.open[p];
    else state.open[p] = true;
    renderList();
    return;
  }

  const btn = e.target.closest("button");
  if (!btn || btn.disabled) return;

  if (btn.dataset.copyUrl) {
    await copyLink(btn.dataset.copyUrl, false);
    return;
  }
  if (btn.dataset.openUrl) {
    const href = address(btn.dataset.openUrl);
    if (href) window.open(href, "_blank", "noopener,noreferrer");
    return;
  }

  const row = btn.closest("[data-port]");
  if (!row) return;
  const port = Number(row.dataset.port);
  const entry = state.items.find((x) => x.port === port);
  const op = btn.dataset.op;
  if (!entry || !op || state.busy[port]) return;

  if (op === "stop") {
    const warn = entry.down
      ? "Ya no responde: solo se quita su publicación."
      : (entry.container
          ? `Se detiene el contenedor ${entry.container}.`
          : `Se cierra el proceso ${entry.process || ""} que escucha en ese puerto${entry.cwd ? ` (${entry.cwd})` : ""}.`) +
        (entry.slug || entry.share ? " También deja de publicarse." : "") +
        " Lo que no esté guardado en ese servidor se pierde.";
    if (!confirm(`¿Detener ${entry.name} (:${port})?\n${warn}`)) return;
    state.busy[port] = "stop";
    renderList();
    const res = await load({ op: "stop", port, addr: entry.addr, label: localLabel(entry) });
    delete state.busy[port];
    renderList();
    if (res) notify(`${entry.name} detenido`);
    return;
  }

  const isShared = Boolean(entry.slug || entry.share);
  const hasCf = Boolean(entry.share?.cf);
  const on = op === "share" ? !isShared : !hasCf;
  state.busy[port] = op === "tunnel" ? "cf" : "share";
  renderList();
  const res = await load({ op, port, on, addr: entry.addr, label: localLabel(entry) });
  delete state.busy[port];
  renderList();
  if (!res) return;
  const now = state.items.find((x) => x.port === port);
  if (op === "tunnel") {
    if (on && now?.share?.cf) await copyLink(now.share.cf.link || now.share.cf.url, true);
    else if (!on) notify("Túnel de Cloudflare cerrado");
  } else {
    if (on && now?.share) await copyLink(now.share.link || now.share.url, true);
    else if (!on) notify("Ya no se publica");
  }
};
