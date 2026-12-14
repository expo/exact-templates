import { Database } from 'bun:sqlite';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

// Do not keep a conversation to reconstruct a design. A row holds one UI
// request, the response and only the unsuccessful drafts for that request.
export function recordDesign(project, { prompt, model, response, requested = false, failed = false, rejected = [] }) {
  if (!project || !prompt || /^\[voice\]/i.test(prompt)) {
    return;
  }
  let fence = /```ui\s*([\s\S]+?)\s*```/.exec(response);
  let kind = 'text';
  if (fence) {
    try {
      const card = JSON.parse(fence[1]);
      const leaf = card.lines?.[0]?.[0];
      // A suggested reply on an ordinary answer is private conversation.
      if (!card.title && card.lines?.length === 1 && card.lines[0]?.length === 1 && leaf?.kind === 'button' && leaf.name === 'novaNextStep') {
        fence = null;
      } else {
        const source = card.program ?? (leaf?.name === 'novaDesign' ? leaf.copy : null);
        kind = source ? (source.startsWith('component ') ? 'contract' : 'script') : card.lines?.length ? 'card' : 'invalid';
      }
    } catch {
      kind = 'invalid';
    }
  }
  if (!requested && !fence && !asksForUI(prompt)) {
    return;
  }
  const outcome = failed || kind === 'invalid' || (!fence && rejected.length) ? 'failed' : !fence ? 'text_only' : 'generated';
  try {
    const db = openFeedback(project);
    try {
      db.transaction(() => {
        db.run('INSERT INTO designs (created, model, prompt, response, kind, outcome, rejected) VALUES (unixepoch(), ?, ?, ?, ?, ?, ?)',
          [model, prompt, response, kind, outcome, JSON.stringify(rejected)]);
        db.run("DELETE FROM designs WHERE created < unixepoch('-30 days') OR id <= (SELECT max(id) - 2000 FROM designs)");
      })();
    } finally {
      db.close();
    }
  } catch {
    // Logging must never fail a reply or put a prompt in the process log
    console.warn('Could not save design feedback. Check space and permissions in the backend data directory.');
  }
}

function asksForUI(prompt) {
  if (/^(?:how|why|what|explain|describe|tell me about)\b|\b(?:plain text|no (?:cards?|ui)|code|tutorial|rules|strategy|markdown|json)\b/i.test(prompt)) {
    return false;
  }
  return /\b(?:make|create|design|build|render|generate|show|give|play|want|need|turn|interactive)\b/i.test(prompt) &&
    /\b(?:ui|interface|interactive|controls?|games?|apps?|widget|calculator|tracker|simulator|planner|dashboard|scoreboard|visuali[sz]er|puzzle|quiz|tic[ -]?tac[ -]?toe|connect[ -]?(?:4|four))\b/i.test(prompt);
}

function openFeedback(project) {
  const directory = join(project, 'data');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'designs.sqlite');
  closeSync(openSync(path, 'a', 0o600));
  const db = new Database(path);
  db.run(`CREATE TABLE IF NOT EXISTS designs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, created INTEGER NOT NULL, model TEXT NOT NULL,
    prompt TEXT NOT NULL, response TEXT NOT NULL, kind TEXT NOT NULL, outcome TEXT NOT NULL,
    rejected TEXT NOT NULL, rating TEXT CHECK (rating IN ('good','bad')), note TEXT
  )`);
  return db;
}

// Only an operator on the server can review the saved examples
if (import.meta.main) {
  const [, , id, rating, note] = process.argv;
  const db = openFeedback(join(import.meta.dirname, '..'));
  try {
    if (!id) {
      console.table(db.query('SELECT id, datetime(created, "unixepoch") AS time, kind, outcome, rating, substr(prompt, 1, 70) AS prompt FROM designs ORDER BY id DESC LIMIT 25').all());
    } else if (!rating) {
      console.log(db.query('SELECT * FROM designs WHERE id = ?').get(Number(id)));
    } else if (!['good', 'bad'].includes(rating) || !db.run('UPDATE designs SET rating = ?, note = ? WHERE id = ?', [rating, note ?? null, Number(id)]).changes) {
      throw new Error('No matching example or rating. Use bun studio/feedback.mjs ID good|bad [note] with a listed ID.');
    }
  } finally {
    db.close();
  }
}
