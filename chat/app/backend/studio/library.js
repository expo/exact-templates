// This file runs inside QuickJS. A screen redraw keeps its state and replaces
// its handlers so each click sees the same closure as the view it came from.
'use strict';
let s, render, markup, actions, heading;

function start(source, saved) {
  s = Object.assign(Object.create({ title, text, metric, button, slider, grid, row, html, lineResult }), JSON.parse(saved));
  render = new Function('"use strict";\n' + source);
  return paint();
}

function paint() {
  markup = '';
  heading = '';
  actions = [];
  const result = render();
  if (typeof result === 'string') {
    html(result);
  }
  return JSON.stringify({ title: heading, html: markup, state: JSON.stringify(s), actions: actions.length });
}

function dispatch({ index, code, value, checked, x, y }) {
  if (code) {
    const event = { target: { value, checked }, x, y };
    new Function('value', 'checked', 'x', 'y', 'event', code).call(event.target, value, checked, x, y, event);
  } else {
    actions[index](value, checked, x, y);
  }
  return paint();
}

function escape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function html(markupText) {
  markup += markupText;
}

function title(value) {
  if (heading) {
    html('<h2>' + escape(value) + '</h2>');
  } else {
    heading = String(value);
  }
}

function text(value) {
  html('<p>' + escape(value) + '</p>');
}

function metric(value, label = '') {
  html('<div class="metric"><strong>' + escape(value) + '</strong><small>' + escape(label) + '</small></div>');
}

function button(label, press, color = '') {
  const index = actions.push(press) - 1;
  const [fill, ink] = String(color).split(/,\s*(?=#)/);
  const style = fill ? ' style="background:' + escape(fill) + (ink ? ';color:' + escape(ink) : '') + '"' : '';
  html('<button data-act="' + index + '"' + style + '>' + escape(label) + '</button>');
}

function slider(key, label, min, max, initial = min, step = 1) {
  const current = s[key] = Math.max(min, Math.min(max, Number(s[key] ?? initial)));
  const index = actions.push(value => { s[key] = Number(value); }) - 1;
  html('<label>' + escape(label) + '<output>' + escape(current) + '</output><input type="range" data-act="' + index +
    '" min="' + escape(min) + '" max="' + escape(max) + '" step="' + escape(step) + '" value="' + escape(current) + '"></label>');
  return current;
}

function grid(columns, draw) {
  html('<div class="grid" style="grid-template-columns:repeat(' + Math.min(16, Math.max(1, Number(columns))) + ', minmax(0,1fr))">');
  draw();
  html('</div>');
}

function row(draw) {
  html('<div class="row">');
  draw();
  html('</div>');
}

function lineResult(cells, goal = Math.sqrt(cells.length)) {
  const size = Math.sqrt(cells.length);
  if (!Number.isInteger(size) || size > 16 || goal < 1 || goal > size) {
    throw new Error('Use a square board up to 16 by 16.');
  }
  const winner = winningLines(size, goal).find(line => cells[line[0]] && line.every(i => cells[i] === cells[line[0]]));
  return winner ? cells[winner[0]] + ' wins' : cells.every(Boolean) ? 'Draw' : '';
}
