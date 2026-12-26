'use strict';

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const routes = new Map();

function setRoutes(models) {
  routes.clear();
  for (const m of models) {
    if (m.geminiEffortRouting !== true || !/^(?:official-)?gemini-(?:[0-9][a-z0-9.-]*|helium)$/i.test(m.id)) continue;
    const efforts = EFFORTS.filter((e) => Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.includes(e));
    if (!efforts.length) continue;
    const fallback = ['medium', 'high', 'low', 'xhigh'].find((e) => efforts.includes(e));
    routes.set(m.id.toLowerCase(), {
      efforts, defaultEffort: efforts.includes(m.defaultReasoningEffort) ? m.defaultReasoningEffort : fallback
    });
  }
}

function routeFor(model) {
  return routes.get(String(model || '').toLowerCase());
}

function catalogRoutes() {
  return [...routes.entries()].sort(([a], [b]) => a.localeCompare(b));
}

// The CLI has no per-turn thinking option in ACP. Send it on the model name
// used only by the transport; CoCode's thread and picker keep the logical ID.
function acpModel(model, requested) {
  const route = routeFor(model);
  if (!route) return model;
  const effort = route.efforts.includes(requested) ? requested : route.defaultEffort;
  return `${model}--cocode-effort-${effort}`;
}

module.exports = { setRoutes, routeFor, catalogRoutes, acpModel };
