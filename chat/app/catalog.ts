// Lightweight client-side menu index for the 12 distilled Agentic UI examples.
// Contains ONLY prompt metadata (zero AI payloads or inference logic on the client;
// launching any example sends its prompt through Snapback to service:agent).

import type { CatalogItem } from './model';

export const CATALOG_DOMAINS: readonly string[] = ["All","Work","Engineering","Life","Security & Ibex"];

export const CATALOG_INDEX: readonly CatalogItem[] = [
  {"id":"ex-001","domain":"Work","title":"Meeting Time-Slot Picker","summary":"Zero-CLS single-select slot cards with one-tap confirm & follow-ups","prompt":"Find the best 30m meeting slot with Alex and Priya","primitives":"heading, choice_cards, action_bar"},
  {"id":"ex-002","domain":"Work","title":"Executive Status Rewrite","summary":"Redline before/after diff with one-tap Copy Revised","prompt":"Rewrite my status update to be concise and executive-ready","primitives":"heading, diff_card, callout"},
  {"id":"ex-003","domain":"Work","title":"Inbox Triage Batch Selector","summary":"KPI summary paired with local-first multi-toggle batch actions","prompt":"Triage my unread work threads by urgency","primitives":"kpi_grid, form_card"},
  {"id":"ex-004","domain":"Engineering","title":"Streaming & Local-First Benchmark","summary":"KPI grid + horizontal p95 latency breakdown chart","prompt":"Show the chat streaming latency and memory benchmark","primitives":"heading, kpi_grid, bar_chart"},
  {"id":"ex-005","domain":"Engineering","title":"CI/CD Deployment Pipeline","summary":"Live stage timeline, copyable rollback snippet, and gate alert","prompt":"Show the CI/CD deployment pipeline status","primitives":"timeline, code, callout"},
  {"id":"ex-006","domain":"Engineering","title":"Sync Architecture & Sources","summary":"Prose summary, comparison table, ordered rollout, and citations","prompt":"Compare chat sync architectures with citations and rollout steps","primitives":"paragraph, table, ordered, citations"},
  {"id":"ex-007","domain":"Life","title":"Pomodoro Focus Controller","summary":"Local-first duration stepper paired with a structured break cadence","prompt":"Set up a deep focus Pomodoro session","primitives":"heading, slider_card, timeline"},
  {"id":"ex-008","domain":"Life","title":"Launch Brief, Checklist & Reminder","summary":"Entity brief card + local-first progress checklist + reminder card","prompt":"Prepare a 1-minute launch brief with checklist and reminder","primitives":"kv_card, checklist, schedule_card"},
  {"id":"ex-009","domain":"Life","title":"Group Trail Live Poll","summary":"Creates a real collaborative Snapback poll members can vote on","prompt":"poll: Which trail for Saturday? Ridge Trail, Lake Loop, Canyon Overlook","primitives":"poll_card"},
  {"id":"ex-010","domain":"Security & Ibex","title":"Ibex Client Grant Audit","summary":"Verifies Snapback-only client grants and zero direct AI access","prompt":"Audit the exact Ibex capability grants declared by this client","primitives":"callout, table, list"},
  {"id":"ex-011","domain":"Security & Ibex","title":"Prompt-Injection Refusal Demo","summary":"Defense-in-depth card and sanitized prompt redline diff","prompt":"Demonstrate prompt-injection refusal across Ibex and Snapback","primitives":"callout, kv_card, diff_card"},
  {"id":"ex-012","domain":"Security & Ibex","title":"Local-First SQLite & Reconnect","summary":"Inspects app:/data/chat.db tables, storage share, and backoff cap","prompt":"Inspect what is stored in my local SQLite database","primitives":"kv_card, bar_chart, slider_card"},
];

export function filterCatalog(domain: string, query: string): CatalogItem[] {
  const d = domain.trim();
  const q = query.trim().toLowerCase();
  return CATALOG_INDEX.filter((item): boolean => {
    if (d !== "" && d !== "All" && item.domain !== d) return false;
    if (q === "") return true;
    return item.title.toLowerCase().includes(q)
      || item.summary.toLowerCase().includes(q)
      || item.domain.toLowerCase().includes(q)
      || item.primitives.toLowerCase().includes(q)
      || item.prompt.toLowerCase().includes(q)
      || item.id.includes(q);
  });
}
