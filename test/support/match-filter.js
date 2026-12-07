'use strict';
/**
 * Evaluates the subset of Meilisearch filter syntax buildFilter writes for locations, against one
 * document, so a test can ask "does this posting match" instead of comparing filter strings.
 * Supports: ( ), AND, OR, NOT, =, IN [..], IS EMPTY, EXISTS.
 */
const TOKEN = /\s*("(?:[^"\\]|\\.)*"|\(|\)|\[|\]|,|=|[A-Za-z_]+)/y;

function tokenize(filter) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < filter.length) {
    const at = TOKEN.lastIndex;
    const hit = TOKEN.exec(filter);
    if (!hit) throw new Error(`unreadable filter near: ${filter.slice(at, at + 40)}`);
    tokens.push(hit[1]);
  }
  return tokens;
}

function matchesFilter(filter, doc) {
  const tokens = tokenize(filter);
  let i = 0;
  const take = (expected) => {
    const token = tokens[i++];
    if (expected && token !== expected) throw new Error(`expected ${expected}, got ${token}`);
    return token;
  };
  const text = () => JSON.parse(take());
  const values = (field) => [].concat(doc[field] ?? []);

  const or = () => {
    let result = and();
    while (tokens[i] === 'OR') { take(); const right = and(); result = result || right; }
    return result;
  };
  const and = () => {
    let result = not();
    while (tokens[i] === 'AND') { take(); const right = not(); result = result && right; }
    return result;
  };
  const not = () => {
    if (tokens[i] !== 'NOT') return term();
    take();
    return !not();
  };
  const term = () => {
    if (tokens[i] === '(') { take('('); const inner = or(); take(')'); return inner; }
    const field = take();
    const op = take();
    if (op === '=') return values(field).includes(text());
    if (op === 'EXISTS') return doc[field] !== undefined;
    if (op === 'IS') { take('EMPTY'); return doc[field] !== undefined && values(field).length === 0; }
    if (op === 'IN') {
      take('[');
      const wanted = [];
      while (tokens[i] !== ']') { wanted.push(text()); if (tokens[i] === ',') take(); }
      take(']');
      return values(field).some((v) => wanted.includes(v));
    }
    throw new Error(`unknown operator ${op}`);
  };

  const result = or();
  if (i !== tokens.length) throw new Error(`unread filter from ${tokens[i]}`);
  return result;
}

module.exports = { matchesFilter };
