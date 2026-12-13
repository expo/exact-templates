// Lower a single, self-contained Contract component to the card VM. Expressions
// and handlers run only in QuickJS. There is no loader, resource or host action.
export function compileContract(source) {
  const root = { level: -1, children: [] };
  const stack = [root];
  for (const line of source.split('\n')) {
    const body = line.trim();
    if (!body || body.startsWith('//')) {
      continue;
    }
    const level = line.indexOf(body);
    while (level <= stack.at(-1).level) {
      stack.pop();
    }
    if (stack.length > 20) {
      throw new Error('Use fewer levels of nested controls.');
    }
    if (/^[a-z][\w-]*=/.test(body) && /^(column|row|box|text|input|button|svg|circle|rect|line|path|ellipse|g)\b/.test(stack.at(-1)?.body)) {
      stack.at(-1).body += ' ' + body;
      continue;
    }
    const item = { level, body, children: [] };
    stack.at(-1).children.push(item);
    stack.push(item);
  }
  const [app] = root.children;
  if (root.children.length !== 1 || !/^component \w+$/.test(app?.body)) {
    throw new Error('Start with component App and indent its state, actions and view.');
  }
  let code = '';
  let view;
  for (const item of app.children) {
    const binding = /^(state|derive) (\w+)(?::[^=]+)?\s*=\s*(.+)$/.exec(item.body);
    const action = /^action (\w+)(?:\((.*?)\))?$/.exec(item.body);
    if (binding) {
      const [, kind, name, value] = binding;
      code += kind === 'state' ? `let ${name}=s.${name}??=(${expression(value)});\n` : `const ${name}=(${expression(value)});\n`;
    } else if (action) {
      const args = (action[2] ?? '').replace(/:[^,]+/g, '');
      code += `function ${action[1]}(${args}){${emit(item.children, true)}}\n`;
    } else if (item.body === 'view' && !view) {
      view = item.children;
    } else {
      throw new Error('Use just state, derive, action and view inside component App.');
    }
  }
  if (!view?.length) {
    throw new Error('Add a view and indent its contents.');
  }
  return code + emit(view, false);
}

function emit(items, action) {
  return items.map(({ body, children }) => {
    const nested = emit(children, action);
    const branch = /^(if |else if )(.+)$/.exec(body);
    if (branch) {
      return `${branch[1]}(${expression(branch[2])}){${nested}}`;
    }
    if (body === 'else') {
      return `else{${nested}}`;
    }
    const loop = /^for (\w+)(?:,\s*(\w+))? in (.+?) key=.+$/.exec(body);
    if (loop) {
      return `(${expression(loop[3])}).forEach((${loop[1]}${loop[2] ? ',' + loop[2] : ''})=>{${nested}});`;
    }
    if (action) {
      const assign = /^(let )?(\w+)\s*=\s*(.+)$/.exec(body);
      if (assign) {
        const [, local, name, value] = assign;
        return `${local ?? 's.' + name + '='}${name}=(${expression(value)});`;
      }
      throw new Error('Use assignments or if inside an action.');
    }
    const [tag, ...fields] = parts(body);
    if (!/^(column|row|box|text|input|button|svg|circle|rect|line|path|ellipse|g)$/.test(tag)) {
      throw new Error('Use column, row, box, text, button, input or svg. Unknown view: ' + tag);
    }
    const label = tag === 'text' ? expression(fields.shift() ?? '""') : '""';
    const props = fields.map(field => {
      const pair = /^([\w-]+)=(.+)$/.exec(field);
      if (!pair) {
        throw new Error('Write attributes as name=value. Wrap expressions with spaces in parentheses.');
      }
      const [, name, raw] = pair;
      const value = expression(raw);
      const deferred = /^(press|change|input)$/.test(name) && !/^\w+$/.test(value);
      return `${JSON.stringify(name)}:${deferred ? '()=>' : ''}(${value})`;
    });
    return `element("${tag}",{${props.join(',')}},(${label}),()=>{${nested}});`;
  }).join('\n');
}

// A field can contain a quoted label, a template or a parenthesized expression
function parts(body) {
  const result = [];
  let start = 0;
  let quote = '';
  let depth = 0;
  for (let i = 0; i <= body.length; i++) {
    const ch = body[i] ?? ' ';
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = '';
      }
    } else if ('"`'.includes(ch)) {
      quote = ch;
    } else if ('(['.includes(ch)) {
      depth++;
    } else if (')]'.includes(ch)) {
      depth--;
    } else if (depth === 0 && /\s/.test(ch)) {
      if (i > start) {
        result.push(body.slice(start, i));
      }
      start = i + 1;
    }
  }
  if (quote || depth) {
    throw new Error('Close each quote and parenthesis on its line.');
  }
  return result;
}

function expression(value) {
  const operators = { and: '&&', or: '||', not: '!' };
  return value.replace(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|\b(?:and|or|not)\b/g, token => operators[token] ?? token);
}
