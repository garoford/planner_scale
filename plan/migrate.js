// Pone al día un plan con un esquema antiguo. Lo usan cli.js y server.js al leer o guardar el plan.
// Devuelve true si cambió algo.
//  - resources (adoptado/descartado) → decisions
//  - resources (evaluando)          → tarjeta en «Por definir»
const nextId = (p, arr) => p + (1 + arr.reduce((m, x) => {
  const n = String(x.id).startsWith(p) ? parseInt(String(x.id).slice(p.length), 10) || 0 : 0; return Math.max(m, n); }, 0));

const DECISION_RULE = "Lo que el usuario decide se registra en Decisiones (cli: decidir). Lo que aún no decide es una tarjeta en Por definir.";

function migrate(p) {
  let changed = false;
  if (!Array.isArray(p.decisions)) { p.decisions = []; changed = true; }
  // Regla: siempre hay al menos un plan y toda tarjeta pertenece a uno
  if (!Array.isArray(p.plans)) { p.plans = []; changed = true; }
  if (!p.plans.length) { p.plans.push({ id: "plan-1", name: "Plan 1" }); changed = true; }
  const planIds = new Set(p.plans.map((x) => x.id));
  for (const c of p.cards || []) if (!planIds.has(c.plan)) { c.plan = p.plans[0].id; changed = true; }
  if (!Array.isArray(p.resources)) return changed;

  p.cards ||= [];
  const areas = new Set((p.areas || []).map((a) => a.id));
  const area = (id) => (areas.has(id) ? id : "");
  for (const r of p.resources) {
    const link = (r.url || "").trim(), title = (r.title || link || "Sin título").trim();
    if (r.status === "evaluando") {
      p.cards.push({ id: nextId("c", p.cards), col: "definir", plan: p.plans[0].id, phase: "", area: area(r.area), priority: "media",
        title, notes: ["Falta decidir: ¿lo adoptamos?", r.note, link].filter(Boolean).join("\n"), checklist: [] });
    } else {
      const d = (r.decision || "").trim();
      const text = r.status === "descartado" ? (d || "Descartado: " + title) : d ? `${title}: ${d}` : title;
      p.decisions.push({ id: nextId("d", p.decisions), text, why: (r.note || "").trim(), area: area(r.area), ref: link, date: r.added || "" });
    }
  }
  delete p.resources;
  if (p.guide) p.guide = p.guide.map((g) => (/recursos? con estado/i.test(g) ? DECISION_RULE : g));
  return true;
}

module.exports = { migrate };
