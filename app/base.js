// Shared helpers and the state every view reads.
const $ = id => document.getElementById(id);
const esc = value =>
  String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = n => Math.round(n).toLocaleString('en-GB');
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;
const short = hash => hash.slice(0, 9);
const baseName = path => path.split('/').pop();
const dirName = path => path.split('/').slice(0, -1).join('/');
const includesAll = (text, query) =>
  query
    .toLowerCase()
    .split(/\s+/)
    .every(word => text.toLowerCase().includes(word));
const NOISE =
  /(^|\/)(package-lock\.json|packages\.lock\.json|[^/]*-lock\.ya?ml|[^/]*\.lock(\.hcl)?)$|\.(png|jpe?g|gif|svg|webp|ico|pdf|woff2?|ttf|otf|zip|xlsx?|docx|pptx|mp4|webm|snap)$/i;
const countHtml = (add, del) =>
  `<span class="count"><span class="plus">+${num(add)}</span> <span class="minus">−${num(del)}</span></span>`;

const PATHS = {
  chevron: 'M4 6l4 4 4-4',
  side: 'M2.5 3.5h11v9h-11zM6.5 3.5v9',
  swap: 'M3 5.5h9M9.5 3L12 5.5 9.5 8M13 10.5H4M6.5 8L4 10.5 6.5 13',
  dots: 'M3 4.5h10M3 8h10M3 11.5h10M6 3v3M10.5 6.5v3M5 10v3',
  copy: 'M5.5 5.5v-3h8v8h-3M2.5 5.5h8v8h-8z',
  open: 'M6.5 3h-4v10.500h10.500v-4M9 2.500h4.500v4.500M13.500 2.500L7.500 8.500',
  whole: 'M8 1.500v4.500M6 4l2 2 2-2M8 14.500v-4.500M6 12l2-2 2 2M2.500 8h11',
  tick: 'M3 8.500l3.500 3.500L13 4.500',
  changes: 'M3 2.500h7l3 3v8H3zM8 5.500v4M6 7.500h4M6 11.500h4',
  graph: 'M4.500 14V2M4.500 11C4.500 7.500 11.500 9 11.500 4.500M10 3.500a1.500 1.500 0 1 0 3 0 1.500 1.500 0 1 0-3 0',
  hotspots: 'M2.500 2.500h11v11h-11zM8.500 2.500v11M8.500 7h5',
  activity: 'M1.500 11C4 11 4 4 6.500 4S9 12 11 12s1.500-5 3.500-5',
};
const icon = name => `<svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="${PATHS[name]}"/></svg>`;

const storage = {
  get(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage is a convenience */
    }
  },
};

const app = {
  desktop: null,
  repo: sampleRepository(),
  refs: [],
  range: null,
  mainline: '',
  stats: null,
  tree: null,
  lists: null,
  pulls: null,
  stamp: '',
};
const state = {
  advanced: storage.get('advanced', false),
  view: 'changes',
  base: '',
  head: '',
  commit: null,
  file: null,
  pull: null,
  keptBase: null,
  list: 'files',
  split: storage.get('split', false),
  wrap: storage.get('wrap', true),
  ignoreSpace: false,
};

const debounce = (act, wait = 350) => {
  let timer;
  return () => {
    clearTimeout(timer);
    timer = setTimeout(act, wait);
  };
};

/* ---------- colours ---------- */
// A folder (its first two levels) or a person keeps one hue in every view. A new name takes the hue used least so far.
const HUES = 10;
let hues = {};
const loadHues = root => {
  hues = storage.get(`hues:${root}`, {});
};
const saveHues = debounce(() => {
  if (!app.repo.sample) storage.set(`hues:${app.repo.root}`, hues);
}, 1000);
function hueOf(kind, name) {
  const known = (hues[kind] ??= {});
  if (!Object.hasOwn(known, name)) {
    const used = Array(HUES).fill(0);
    for (const [group, names] of Object.entries(hues))
      for (const hue of Object.values(names))
        if (group === kind) used[hue] += 1000;
        else if (group !== 'person' && kind !== 'person') used[hue]++;
    known[name] = used.indexOf(Math.min(...used));
    saveHues();
  }
  return `--c:var(--h${known[name] % HUES})`;
}
function folderHue(folder) {
  const parts = folder.split('/').filter(Boolean).slice(0, 2);
  return hueOf(parts.length > 1 ? 'inner' : 'top', parts.join('/') || 'Top level');
}
const fileHue = path => folderHue(dirName(path));
const personHue = name => hueOf('person', name);
const initials = name =>
  name
    .split(/[\s.\-_]+/)
    .filter(Boolean)
    .map(word => [...word][0])
    .filter((_, i, all) => i === 0 || i === all.length - 1)
    .join('')
    .toUpperCase();
const faceHtml = name =>
  `<span class="face" style="${personHue(name)}" aria-hidden="true">${esc(initials(name))}</span>`;
const canMove = () => !matchMedia('(prefers-reduced-motion:reduce)').matches;
// A soft line through [x, y] points that never swings past them.
const curve = points =>
  points
    .map(([x, y], i) => {
      if (!i) return `${x} ${y}`;
      const [px, py] = points[i - 1],
        mid = (px + x) / 2;
      return `C${mid} ${py} ${mid} ${y} ${x} ${y}`;
    })
    .join('');

let jobs = 0;
async function busy(work) {
  $('busy').classList.toggle('on', ++jobs > 0);
  try {
    return await work();
  } catch (error) {
    toast(error.message || String(error));
  } finally {
    $('busy').classList.toggle('on', --jobs > 0);
  }
}

let toastTimer;
function toast(message, seconds = 12) {
  const refused = message.startsWith('EPERM');
  $('toast').innerHTML =
    `<span>${esc(refused ? 'This app is not allowed to run git. Allow full access to read your repositories.' : message.slice(0, 900))}</span>${refused && app.desktop?.permissions ? '<button id="toast-allow">Permissions</button>' : ''}<button id="toast-close">Close</button>`;
  (document.querySelector('dialog[open]') || document.body).append($('toast')); // an open dialog covers everything outside it
  $('toast').hidden = false;
  $('toast-close').onclick = () => {
    $('toast').hidden = true;
  };
  if ($('toast-allow')) $('toast-allow').onclick = () => app.desktop.permissions.manage().catch(console.error);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $('toast').hidden = true;
  }, seconds * 1000);
}

const UNITS = [
  [31536000, 'year', 'y'],
  [2592000, 'month', 'mo'],
  [604800, 'week', 'w'],
  [86400, 'day', 'd'],
  [3600, 'hour', 'h'],
  [60, 'minute', 'min'],
];
function elapsed(time) {
  const seconds = Date.now() / 1000 - time,
    unit = UNITS.find(([size]) => seconds >= size);
  return unit && { count: Math.floor(seconds / unit[0]), word: unit[1], letters: unit[2] };
}
function ago(time) {
  const past = elapsed(time);
  return past ? `${plural(past.count, past.word)} ago` : 'just now';
}
function shortAge(time) {
  const past = elapsed(time);
  return past ? `${past.count} ${past.letters}` : 'now';
}

// Calls act with the value of the closest data-<attribute> on each click inside the element.
function onPick(id, attribute, act) {
  $(id).addEventListener('click', event => {
    const hit = event.target.closest(`[data-${attribute}]`);
    if (hit) act(hit.getAttribute(`data-${attribute}`), event);
  });
}

addEventListener('pointermove', event => {
  const target = event.target.closest?.('[data-tip]'),
    tip = $('tip');
  tip.hidden = !target;
  if (!target) return;
  tip.textContent = target.dataset.tip;
  const box = tip.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(event.clientX + 14, innerWidth - box.width - 8))}px`;
  tip.style.top = `${event.clientY + 20 + box.height > innerHeight ? event.clientY - box.height - 10 : event.clientY + 20}px`;
});
