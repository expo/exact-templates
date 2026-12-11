// Lightweight client-side menu index for the 12 distilled Agentic UI examples.
// Contains ONLY prompt metadata (zero AI payloads or inference logic on the client;
// launching any example sends its prompt through Snapback to service:agent).

import type { CatalogItem } from './model';

export const CATALOG_DOMAINS: readonly string[] = ["All","Work","Engineering","Life","Security"];

export const CATALOG_INDEX: readonly CatalogItem[] = [
  {"id":"ex-001","domain":"Work","title":"Find a meeting time","summary":"Pick one of a few times, then confirm it","prompt":"Find the best 30m meeting slot with Alex and Priya","primitives":"heading, card: choice, number, button"},
  {"id":"ex-002","domain":"Work","title":"Rewrite a status update","summary":"See the edits side by side and copy the new text","prompt":"Rewrite my status update to be concise and executive-ready","primitives":"heading, card: mark, button; callout"},
  {"id":"ex-003","domain":"Work","title":"Triage the inbox","summary":"What is waiting, and a list to act on in one go","prompt":"Triage my unread work threads by urgency","primitives":"card: metric, divider, check, button"},
  {"id":"ex-004","domain":"Engineering","title":"Compare streaming speed","summary":"The numbers, and a chart of where the time goes","prompt":"Show the chat streaming latency and memory benchmark","primitives":"heading, card: metric, text, meter"},
  {"id":"ex-005","domain":"Engineering","title":"Follow a deployment","summary":"Each stage as it runs, with a rollback snippet","prompt":"Show the CI/CD deployment pipeline status","primitives":"card: badge, mark, code, button; callout"},
  {"id":"ex-006","domain":"Engineering","title":"Explain a sync design","summary":"A summary, a comparison table, the steps and sources","prompt":"Compare chat sync architectures with citations and rollout steps","primitives":"paragraph, table, ordered, card: mark"},
  {"id":"ex-007","domain":"Life","title":"Plan a focus session","summary":"Set its length and see when the breaks come","prompt":"Set up a deep focus Pomodoro session","primitives":"heading, card: number, mark, button"},
  {"id":"ex-008","domain":"Life","title":"Get ready for a launch","summary":"The key facts, a checklist and a reminder","prompt":"Prepare a 1-minute launch brief with checklist and reminder","primitives":"card: text, badge; checklist; reminder"},
  {"id":"ex-009","domain":"Life","title":"Pick a trail together","summary":"A poll everyone in the conversation can vote in","prompt":"Make a poll: Which trail for Saturday? Ridge Trail, Lake Loop or Canyon Overlook","primitives":"poll"},
  {"id":"ex-010","domain":"Security","title":"Check what the app can reach","summary":"What the app is allowed to do, and what it cannot","prompt":"What can this app reach, and what can’t it?","primitives":"callout, card: mark, button; list"},
  {"id":"ex-011","domain":"Security","title":"Spot a hidden instruction","summary":"How Nova turns down an instruction hidden in a message","prompt":"Show me how you handle an instruction hidden in a message","primitives":"callout, card: text, mark"},
  {"id":"ex-012","domain":"Security","title":"See what this phone keeps","summary":"What the app stores on the device","prompt":"What does this app keep on my phone?","primitives":"card: text, meter, number, button"},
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
