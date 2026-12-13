import { openProgram } from './runtime.mjs';

const root = document.querySelector('main');
const send = value => parent.postMessage(value, '*');
let program;
let height = 0;
let saved = '{}';
let current = '{}';

window.addEventListener('message', async event => {
  if (event.source !== parent || typeof event.data !== 'string' || !event.data.startsWith('open:')) {
    return;
  }
  const { source, state } = JSON.parse(event.data.slice(5));
  try {
    program = await openProgram(source, state);
    saved = current = program.first.state;
    show(program.first);
  } catch {
    failed();
  }
}, { once: true });

new ResizeObserver(() => {
  const next = Math.ceil(root.getBoundingClientRect().height);
  if (root.hasChildNodes() && next > 0 && next !== height) {
    height = next;
    send('height:' + height);
  }
}).observe(root);
send('ready');

function failed() {
  program?.close();
  program = undefined;
  root.textContent = 'This design stopped working. Reset it or ask Nova for a change.';
}

// Parse into an inert template. Build fresh elements from display attributes
// only. Event code belongs to QuickJS and never becomes a DOM handler.
const tags = new Set('article section header footer div span p strong em b i small br hr h1 h2 h3 h4 ol ul li table thead tbody tr th td button input output select option label textarea progress meter details summary pre code svg g path rect circle ellipse polygon polyline line text tspan defs lineargradient radialgradient stop'.split(' '));
const attributes = new Set('style class role aria-label aria-pressed aria-hidden title value min max step placeholder disabled checked selected rows colspan viewbox width height d x y dx dy x1 y1 x2 y2 rx ry r cx cy points transform opacity fill fill-opacity stroke stroke-width stroke-dasharray stroke-linecap stroke-linejoin text-anchor font-size font-weight offset stop-color data-act'.split(' '));

function build(node, depth) {
  if (node.nodeType === Node.TEXT_NODE) {
    return document.createTextNode(node.data);
  }
  if (depth > 20 || !tags.has(node.localName?.toLowerCase())) {
    return '';
  }
  const element = node.namespaceURI === 'http://www.w3.org/2000/svg'
    ? document.createElementNS(node.namespaceURI, node.localName) : document.createElement(node.localName);
  for (const { name, value } of node.attributes) {
    if (attributes.has(name.toLowerCase()) && !/url\s*\(/i.test(value)) {
      element.setAttribute(name, value);
    } else if (name === 'type' && /^(range|number|checkbox|radio|button|text|color)$/.test(value)) {
      element.setAttribute(name, value);
    } else if (['onclick', 'oninput', 'onchange'].includes(name)) {
      element.dataset[name] = value;
    }
  }
  // Contract emits user-select as an inline style. The class also sets
  // WebKit's prefixed spelling in views that require it.
  if (element.style.userSelect === 'text') {
    element.classList.add('selectable');
  }
  for (const child of node.childNodes) {
    element.append(build(child, depth + 1));
  }
  return element;
}

function show(frame) {
  const template = document.createElement('template');
  template.innerHTML = frame.html;
  if (template.content.querySelectorAll('*').length > 600) {
    throw new Error('Too many elements.');
  }
  const next = document.createDocumentFragment();
  for (const child of template.content.childNodes) {
    next.append(build(child, 0));
  }
  for (const button of next.querySelectorAll('button')) {
    if (!button.textContent.trim() && !button.hasAttribute('aria-label')) {
      button.setAttribute('aria-label', 'Tile ' + (Number(button.dataset.act) + 1));
    }
    const color = button.style.backgroundColor.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
    if (color && !button.style.color) {
      const [r, g, b] = color.slice(1).map(n => (Number(n) / 255) ** 2.2);
      button.style.color = r * .2126 + g * .7152 + b * .0722 > .18 ? '#111' : 'white';
    }
  }
  if (!next.children.length && !next.textContent.trim()) {
    throw new Error('No visible content.');
  }
  reconcile(root, next);
}

// Keep a slider under the finger and a text field's insertion point.
// Replacing the control during a drag ends tracking on WebKit.
function reconcile(parent, template) {
  let index = 0;
  for (const child of Array.from(template.childNodes)) {
    const old = parent.childNodes[index++];
    if (!old) {
      parent.append(child);
    } else if (old.nodeName !== child.nodeName || old.namespaceURI !== child.namespaceURI) {
      old.replaceWith(child);
    } else if (child.nodeType === Node.TEXT_NODE) {
      if (old.data !== child.data) {
        old.data = child.data;
      }
    } else {
      for (const name of old.getAttributeNames()) {
        if (!child.hasAttribute(name)) {
          old.removeAttribute(name);
        }
      }
      for (const { name, value } of child.attributes) {
        if (old.getAttribute(name) !== value) {
          old.setAttribute(name, value);
        }
      }
      if (old.matches('input')) {
        if (old.value !== child.value) {
          old.value = child.value;
        }
        old.checked = child.checked;
      }
      reconcile(old, child);
    }
  }
  while (parent.childNodes.length > index) {
    parent.lastChild.remove();
  }
}

for (const type of ['click', 'input', 'change']) {
  root.addEventListener(type, event => {
    const control = event.target.closest('[data-act],[data-on' + type + ']');
    if (!control || !program) {
      return;
    }
    const code = control.dataset['on' + type];
    if (!code && type !== (control.matches('input,select,textarea') ? 'input' : 'click')) {
      if (type === 'change') {
        save();
      }
      return;
    }
    const rect = control.getBoundingClientRect();
    try {
      const frame = program.act({
        index: Number(control.dataset.act), code, value: control.value, checked: control.checked,
        x: event.clientX - rect.x, y: event.clientY - rect.y,
      });
      show(frame);
      current = frame.state;
      // Redraw on every input, and commit the thumb's final position on change
      if (type !== 'input' || control.type !== 'range') {
        save();
      }
    } catch {
      failed();
    }
  });
}

function save() {
  if (current !== saved) {
    saved = current;
    send('state:' + saved);
  }
}
