// Turns parsed hunks into table rows, with syntax colouring and the changed words marked.
const LANGUAGES = {
  cs: 'csharp',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  tf: 'hcl',
  tfvars: 'hcl',
  hcl: 'hcl',
  md: 'markdown',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  py: 'python',
  sql: 'sql',
  html: 'xml',
  xml: 'xml',
  csproj: 'xml',
  props: 'xml',
  targets: 'xml',
  svg: 'xml',
  vue: 'xml',
  css: 'css',
  scss: 'scss',
  less: 'less',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  rs: 'rust',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  toml: 'ini',
  ini: 'ini',
  lua: 'lua',
  r: 'r',
  graphql: 'graphql',
};
const MAX_LINES = 2000,
  MAX_COLOURED = 200000;

self.hljs?.registerLanguage('hcl', () => ({
  keywords: {
    keyword:
      'resource data module variable output locals provider terraform include dependency dependencies inputs generate remote_state moved import removed check for_each count depends_on lifecycle dynamic for in if',
    literal: 'true false null',
  },
  contains: [
    hljs.HASH_COMMENT_MODE,
    hljs.C_LINE_COMMENT_MODE,
    hljs.C_BLOCK_COMMENT_MODE,
    hljs.QUOTE_STRING_MODE,
    hljs.NUMBER_MODE,
  ],
}));

function colourLines(text, path) {
  const language = LANGUAGES[path.split('.').pop().toLowerCase()];
  if (!self.hljs || !language || !hljs.getLanguage(language) || text.length > MAX_COLOURED)
    return text.split('\n').map(esc);
  const open = [];
  return hljs
    .highlight(text, { language, ignoreIllegals: true })
    .value.split('\n')
    .map(line => {
      const start = open.join('');
      for (const tag of line.match(/<span[^>]*>|<\/span>/g) || []) tag[1] === '/' ? open.pop() : open.push(tag);
      return start + line + '</span>'.repeat(open.length);
    });
}

// Wraps the characters from start to end in <mark>, counting text only and never crossing a tag.
function markRange(html, start, end) {
  let at = 0,
    out = '',
    marking = false;
  const mark = on => {
    if (on !== marking) {
      out += on ? '<mark>' : '</mark>';
      marking = on;
    }
  };
  for (const token of html.match(/<[^>]+>|&[^;]+;|[\s\S]/g) || []) {
    if (token.length > 1 && token[0] === '<') {
      mark(false);
      out += token;
      continue;
    }
    mark(at >= start && at < end);
    out += token;
    at++;
  }
  mark(false);
  return out;
}
function markPair(before, after) {
  const a = before.text,
    b = after.text,
    max = Math.min(a.length, b.length);
  if (Math.max(a.length, b.length) > 2000) return;
  let start = 0,
    end = 0;
  while (start < max && a[start] === b[start]) start++;
  while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  if (!max || start + end < max * 0.3) return;
  for (const line of [before, after]) line.html = markRange(line.html, start, line.text.length - end);
}

// Colours every line and returns [old, new] pairs for the side-by-side layout.
function prepareHunk(hunk, path) {
  for (const [own, side] of [
    ['-', 'old'],
    ['+', 'new'],
  ]) {
    const lines = hunk.lines.filter(line => line.type === ' ' || line.type === own);
    colourLines(lines.map(line => line.text).join('\n'), path).forEach((html, i) => {
      if (lines[i] && (side === 'new' || lines[i].type === '-')) lines[i].html = html;
    });
  }
  const pairs = [],
    lines = hunk.lines.filter(line => line.type !== '\\');
  for (let i = 0; i < lines.length;) {
    if (lines[i].type === ' ') {
      pairs.push([lines[i], lines[i]]);
      i++;
      continue;
    }
    const removed = [],
      added = [];
    for (; i < lines.length && lines[i].type !== ' '; i++) (lines[i].type === '-' ? removed : added).push(lines[i]);
    for (let k = 0; k < Math.max(removed.length, added.length); k++) {
      if (removed[k] && added[k]) markPair(removed[k], added[k]);
      pairs.push([removed[k], added[k]]);
    }
  }
  hunk.pairs = pairs;
}

const TONE = { '+': 'a', '-': 'd', ' ': '' };
const sideCells = (line, side) =>
  line
    ? `<td class="n ${TONE[line.type]}">${line[side]}</td><td class="t ${TONE[line.type]}" data-s="${line.type}">${line.html}</td>`
    : '<td class="n void"></td><td class="t void"></td>';
const splitRow = ([before, after]) => `<tr>${sideCells(before, 'old')}${sideCells(after, 'new')}</tr>`;
function unifiedRow(line, i, lines) {
  if (line.type === '\\')
    return '<tr><td class="n"></td><td class="n"></td><td class="t"><small>No line break at the end of the file</small></td></tr>';
  const tone = TONE[line.type];
  const ends = tone
    ? `${lines[i - 1]?.type === line.type ? '' : 'top'} ${lines[i + 1]?.type === line.type ? '' : 'end'}`
    : ''; // a run of changed lines has round corners
  return `<tr class="${ends}"><td class="n ${tone}">${line.old ?? ''}</td><td class="n ${tone}">${line.new ?? ''}</td><td class="t ${tone}" data-s="${line.type}">${line.html}</td></tr>`;
}
function diffTable(hunks, { split, all, context }) {
  const span = split ? 4 : 3;
  let html = '',
    budget = all ? Infinity : MAX_LINES,
    reached = 1;
  for (const hunk of hunks) {
    if (budget <= 0) break;
    const hiddenLines = hunk.newStart - reached;
    if (hiddenLines > 0)
      html += `<tr class="gap"><td colspan="${span}"><button data-act="more" data-tip="Show more lines around the changes">${plural(hiddenLines, 'unchanged line')}${hunk.section ? `, then inside ${esc(hunk.section.replace(/[\s:{(]+$/, ''))}` : ''}</button></td></tr>`;
    const rows = split ? hunk.pairs.map(splitRow) : hunk.lines.map(unifiedRow);
    html += rows.slice(0, budget).join('');
    budget -= rows.length;
    reached = Math.max(1, hunk.newStart) + hunk.lines.filter(line => line.new).length;
  }
  const last = hunks.at(-1).lines,
    below = last.length - 1 - last.findLastIndex(line => line.type !== ' '); // fewer than asked for: the file ends there
  if (budget >= 0 && below >= context)
    html += `<tr class="gap"><td colspan="${span}"><button data-act="more">Show more lines below</button></td></tr>`;
  return `<table class="code">${split ? '<colgroup><col class="n"><col><col class="n"><col></colgroup>' : ''}<tbody>${html}</tbody></table>${budget < 0 ? '<p>This file is long, so only its start is shown. <button class="btn" data-act="all">Show every line</button></p>' : ''}`;
}
