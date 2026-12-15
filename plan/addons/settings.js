import { rcLocal } from "./rc-local.js";

const settings = $("#settings-dialog");
const addons = [rcLocal];

function openDialog(dlg) {
  toggleSide(false);
  dlg.showModal();
}
for (const btn of document.querySelectorAll("[data-dismiss]"))
  btn.onclick = () => btn.closest("dialog").close();

$("#settings-open").onclick = () => {
  $("#prefs-theme").value = document.documentElement.dataset.theme || "";
  openDialog(settings);
  for (const addon of addons) addon.refresh();
};
for (const tab of settings.querySelectorAll("[data-prefs]")) {
  tab.onclick = () => {
    for (const item of settings.querySelectorAll("[data-prefs]")) {
      if (item === tab) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
      $("#prefs-" + item.dataset.prefs).hidden = item !== tab;
    }
    $("#prefs-title").textContent = tab.textContent;
  };
}
$("#prefs-theme").onchange = e => {
  const theme = e.target.value;
  applyTheme(theme);
  try { localStorage.setItem(LS + "-theme", theme); } catch {}
  if (view === "flujos") render();
};

for (const addon of addons) {
  const key = LS + "-addon-" + addon.id;
  let enabled = true;
  try { enabled = localStorage.getItem(key) !== "off"; } catch {}
  const row = document.createElement("label");
  row.className = "prefs-row";
  row.innerHTML = `<span>${esc(addon.name)}<small></small></span>
    <input type="checkbox" role="switch" class="addon-toggle" aria-label="${esc(addon.name)}" disabled>`;
  $("#prefs-addons").append(row);
  const control = $("input", row);
  const update = available => {
    control.disabled = !available;
    control.checked = available && enabled;
    $("small", row).textContent = available ? "" : addon.unavailable;
    addon.button.hidden = !control.checked;
    if (!control.checked && addon.dialog.open) addon.dialog.close();
  };
  control.onchange = () => {
    enabled = control.checked;
    try { localStorage.setItem(key, enabled ? "on" : "off"); } catch {}
    update(!control.disabled);
  };
  addon.button.onclick = () => {
    openDialog(addon.dialog);
    addon.open();
  };
  addon.refresh = async () => {
    try { update(await addon.detect()); } catch { update(false); }
  };
  addon.refresh();
  window.addEventListener("focus", addon.refresh);
}
