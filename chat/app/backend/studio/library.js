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

function text(value, selectable = false) {
  html((selectable === true ? '<p class="selectable">' : '<p>') + escape(value) + '</p>');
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

const { abs, min, max, round, ceil, floor, sqrt, pow, sin, cos, random } = Math;
const range = n => Array.from({ length: Math.min(n, 512) }, (_, i) => i);
const tags = { column: 'div', row: 'div', box: 'div', text: 'span' };

function element(kind, props, content, children) {
  if (!heading && !actions.length && kind === 'text' && (props['font-weight'] >= 600 || props['font-size'] >= 20) && content) {
    title(content);
    return;
  }
  const tag = tags[kind] ?? kind;
  const layout = kind === 'column' || kind === 'row' ? 'display:flex;flex-direction:' + kind + ';' : '';
  let style = layout;
  let attributes = '';
  for (const [name, value] of Object.entries(props)) {
    if (/^(press|input|change|appearance|testId)$/.test(name)) {
      continue;
    }
    if (/^(disabled|checked)$/.test(name)) {
      attributes += value ? ' ' + name : '';
    } else if (/^(type|min|max|step|value|placeholder|aria-label|viewBox|cx|cy|r|rx|ry|x|y|x1|y1|x2|y2|d|fill|stroke|stroke-width)$/.test(name)) {
      attributes += ' ' + name + '="' + escape(value) + '"';
    } else {
      const unit = typeof value === 'number' && /^(gap|width|height|(?:min|max)-(?:width|height)|font-size|border-radius|padding.*|margin.*)$/.test(name) ? 'px' : '';
      style += name + ':' + value + unit + ';';
    }
  }
  const handle = props.press ?? props.input ?? props.change;
  if (handle) {
    const index = actions.push((value, checked) => {
      if (!props.disabled) {
        handle(props.type === 'range' ? Number(value) : props.type === 'checkbox' ? checked : value);
      }
    }) - 1;
    attributes = ' data-act="' + index + '"' + attributes;
  }
  html('<' + tag + attributes + (style ? ' style="' + escape(style) + '"' : '') + '>');
  if (kind !== 'input') {
    html(escape(content));
    children();
    html('</' + tag + '>');
  }
}
