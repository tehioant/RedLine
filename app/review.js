// The Review view: a bar chart of the change, the continuous diff, the file tree and the strip that maps it.
const HEAVY = 1200;
const STATUS = { A: 'new', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed', '?': 'not tracked yet' };
let entries = new Map(),
  nearby = null,
  jumpedAt = 0;
const shutFolders = new Set();

/* ---------- viewed marks ---------- */
// A mark holds as long as both sides of the file keep the same content, also after a new commit.
const seenKey = file => `${file.path}|${file.id ?? app.range.key}|${file.add}|${file.del}`;
const seenMarks = () => new Set(storage.get(`seen:${app.repo.root}`, []));
const isSeen = path => entries.get(path)?.seen;
function setSeen(path, seen, smooth = true) {
  const entry = entries.get(path);
  if (!entry) return;
  setSeenAll([entry], seen, smooth);
  if (seen && entry.el.offsetTop < $('flow').scrollTop) scrollToEntry(entry);
}
// Changes the marks in place: drawing the lists again takes too long when a change has many files.
function setSeenAll(changed, seen, smooth = false) {
  const marks = seenMarks(),
    paths = new Set(changed.map(entry => entry.file.path));
  for (const entry of changed) {
    seen ? marks.add(seenKey(entry.file)) : marks.delete(seenKey(entry.file));
    entry.seen = seen;
    setFolded(entry, seen, smooth);
    entry.el.querySelector('input').checked = seen;
  }
  storage.set(`seen:${app.repo.root}`, [...marks].slice(-3000));
  for (const mark of document.querySelectorAll('#spine [data-path],#branch [data-leaf],#list-files [data-path]')) {
    if (!paths.has(mark.dataset.path ?? mark.dataset.leaf)) continue;
    mark.classList.toggle('seen', seen);
    const tick = mark.querySelector('.tick');
    if (tick) tick.innerHTML = tickHtml(seen);
  }
  renderProgress();
}
const tickHtml = seen => (seen ? icon('tick') : '<i class="dot"></i>');
function renderProgress() {
  const total = entries.size,
    done = [...entries.values()].filter(entry => entry.seen).length;
  $('progress').hidden = !total;
  $('progress-text').textContent =
    done === total ? `All ${plural(total, 'file')} viewed` : `${num(done)} of ${plural(total, 'file')} viewed`;
  $('progress-bar').style.width = `${total ? (done / total) * 100 : 0}%`;
}

/* ---------- comparing ---------- */
// The order of the sidebar tree: folders before files at every level.
function byTreeOrder(a, b) {
  const left = a.path.split('/'),
    right = b.path.split('/');
  let i = 0;
  while (i < left.length - 1 && i < right.length - 1 && left[i] === right[i]) i++;
  return (i === left.length - 1) - (i === right.length - 1) || left[i].localeCompare(right[i]);
}
const sideName = rev =>
  rev === shownPull()?.headRev ? state.pull.head : /^[0-9a-f]{40}$/.test(rev) ? short(rev) : rev;
let compareRun = 0;
async function compare() {
  const run = ++compareRun;
  $('pick-base').textContent = sideName(state.base);
  $('pick-head').textContent = sideName(state.head);
  $('stale').hidden = true;
  if (!app.repo.sample) storage.set('last', { root: app.repo.root, base: state.base, head: state.head });
  const stamp = app.repo.fingerprint(state.head).catch(() => ''); // read first, so that an edit made meanwhile is noticed later
  let result;
  try {
    result = await app.repo.compare(state);
  } catch (error) {
    if (run === compareRun) {
      app.range = null;
      renderReview();
    }
    throw error;
  }
  if (run !== compareRun) return;
  app.range = result;
  app.range.files.sort(byTreeOrder);
  renderReview();
  const known = await stamp;
  if (run === compareRun) app.stamp = known;
}
async function checkForChanges() {
  if (app.repo.sample || !app.stamp || jobs) return;
  const { repo } = app,
    head = state.head,
    now = await repo.fingerprint(head).catch(() => '');
  if (now && repo === app.repo && head === state.head && now !== app.stamp) $('stale').hidden = false;
}

/* ---------- the page ---------- */
const BRANCH = '<svg id="branch" aria-hidden="true"></svg><p class="hint" id="branch-hint"></p>',
  MAX_SHOWN = 90;
// A bar per file, coloured by folder: up for added lines, down for removed ones.
// Heights follow the square root of the lines, so that one huge file does not flatten the others.
function drawBranch(fresh) {
  const svg = $('branch'),
    files = [...entries.values()];
  if (!svg?.clientWidth || !files.length) return; // not on the page now
  const lines = ({ file }) => file.add + file.del,
    floor = files.length > MAX_SHOWN ? files.map(lines).sort((a, b) => b - a)[MAX_SHOWN - 1] : -1;
  const shown = files.filter(entry => lines(entry) >= floor).slice(0, MAX_SHOWN),
    most = Math.max(1, ...shown.flatMap(({ file }) => [file.add, file.del]));
  const step = svg.clientWidth / shown.length,
    named = step >= 96,
    wide = named ? Math.min(step - 16, 150) : Math.max(2, step * 0.74),
    round = Math.min(3, wide / 3);
  const high = 96,
    low = 48,
    tall = (count, room) => (count ? 3 + Math.sqrt(count / most) * (room - 3) : 0),
    fits = Math.floor((step - 12) / 7.4);
  const height = high + Math.max(...shown.map(({ file }) => tall(file.del, low))) + (named ? 32 : 6);
  svg.style.height = `${height}px`;
  svg.classList.toggle('grow-in', fresh);
  svg.innerHTML = shown
    .map(({ file, seen }, i) => {
      const name = baseName(file.path),
        x = i * step,
        up = tall(file.add, high - 2),
        rise = `x="${x}" width="${wide}" rx="${round}" style="--i:${i / shown.length};transform-origin:0 ${high}px"`;
      return `<g data-leaf="${esc(file.path)}" class="${seen ? 'seen' : ''}" style="${fileHue(file.path)}" data-tip="${esc(`${file.path}\n${file.binary ? 'binary' : `${num(file.add)} added, ${num(file.del)} removed`}`)}"><rect x="${x}" width="${step}" height="${height}" fill="transparent"/><rect class="up rise" ${rise} y="${high - up}" height="${up}"/><rect class="down rise" ${rise} y="${high + 2}" height="${tall(file.del, low)}"/>${named ? `<text x="${x}" y="${height - 5}">${esc(name.length > fits ? `${name.slice(0, fits - 1)}…` : name)}</text>` : ''}</g>`;
    })
    .join('');
  $('branch-hint').textContent =
    `${shown.length < files.length ? `The ${shown.length} largest files. ` : ''}Bars up are added lines, bars down are removed. Each colour is a folder.`;
}
function headHtml() {
  const { range } = app;
  if (!range)
    return '<div class="hero"><h1>These two sides cannot be compared</h1><p>Pick another branch or commit at the top of the window.</p></div>';
  const add = range.files.reduce((sum, f) => sum + f.add, 0),
    del = range.files.reduce((sum, f) => sum + f.del, 0);
  const size = `<b>${plural(range.files.length, 'file')}</b> with ${countHtml(add, del)} lines`;
  if (state.commit) {
    const commit = range.commits[0];
    return `<div class="hero"><h1>${esc(commit.subject)}</h1><p>${esc(commit.author)} changed ${size}, ${ago(commit.time)}, in commit ${esc(short(commit.hash))}.</p><div class="acts"><button class="btn" data-act="whole-range">Back to all of ${esc(sideName(state.head))}</button></div>${BRANCH}</div>`;
  }
  if (!range.files.length)
    return `<div class="hero"><h1>${esc(sideName(state.head))} has nothing new for ${esc(sideName(state.base))}</h1><p>Pick a branch to review, or read the latest commit.</p><div class="acts"><button class="btn main" data-act="latest">Read the latest commit</button></div></div><div class="pick">${branchItems(reviewable().slice(0, 12))}</div>`;
  const people = [...new Set(range.commits.map(c => c.author))];
  const who = people.length
    ? ` by ${
        people.length > 3
          ? `${people.length} people`
          : people
              .map(esc)
              .join(', ')
              .replace(/, ([^,]*)$/, ' and $1')
      }`
    : '';
  const pull = shownPull(),
    link =
      pull && /^https:\/\//.test(pull.url)
        ? `<div class="acts"><a class="btn" href="${esc(pull.url)}" target="_blank" rel="noopener">Open on GitHub</a></div>`
        : '';
  const from = pull
    ? `Pull request #${pull.number} by ${esc(pull.author)}, from ${esc(pull.head)} into ${esc(pull.base)}. `
    : '';
  return `<div class="hero"><h1>${esc(pull ? pull.title : sideName(state.head))}</h1><p>${from}${plural(range.ahead, 'commit')}${pull ? '' : who}. ${size}.${range.behind ? ` ${esc(sideName(state.base))} has moved on by ${plural(range.behind, 'commit')} since.` : ''}</p>${link}${BRANCH}</div>`;
}
function fileHtml(entry, index) {
  const { file, seen } = entry,
    dir = dirName(file.path),
    word = file.nested ? 'another repository' : STATUS[file.status],
    canOpen = app.desktop?.shell && !app.repo.sample && file.status !== 'D';
  return `<article class="file" data-index="${index}" data-path="${esc(file.path)}"><header>
    <button class="fold" data-act="fold" aria-expanded="false"><i class="leaf" style="${fileHue(file.path)}"></i><span><b>${esc(baseName(file.path))}</b>${dir || word ? `<em>${esc(dir)}${word ? `${dir ? ', ' : ''}${file.status === 'R' ? `renamed from ${esc(file.old)}` : word}` : ''}</em>` : ''}</span></button>
    ${file.binary ? '<small>binary</small>' : countHtml(file.add, file.del)}
    <button class="icon" data-adv data-act="context" data-tip="Show the whole file" aria-label="Show the whole file">${icon('whole')}</button>
    <button class="icon" data-adv data-act="copy" data-tip="Copy the path" aria-label="Copy the path">${icon('copy')}</button>
    ${canOpen ? `<button class="icon" data-adv data-act="open" data-tip="Open the file on this computer" aria-label="Open the file on this computer">${icon('open')}</button>` : ''}
    <label class="see" data-tip="Mark as viewed and fold (v)"><input type="checkbox" ${seen ? 'checked' : ''}> Viewed</label></header><div class="body"></div></article>`;
}
function renderReview() {
  const flow = $('flow'),
    files = (app.range?.files || []).slice(0, MAX_FILES),
    marks = app.range ? seenMarks() : new Set(),
    dropped = (app.range?.files.length || 0) - files.length;
  nearby?.disconnect();
  entries = new Map(files.map(file => [file.path, { file, context: 3, seen: marks.has(seenKey(file)), all: false }]));
  flow.innerHTML =
    headHtml() +
    [...entries.values()].map(fileHtml).join('') +
    (dropped > 0
      ? `<p class="empty">${plural(dropped, 'more file')} left out. Compare a smaller range to read them.</p>`
      : '');
  flow.scrollTop = 0;
  nearby = new IntersectionObserver(
    hits => {
      for (const hit of hits) if (hit.isIntersecting) busy(() => loadEntry(entries.get(hit.target.dataset.path)));
    },
    { root: flow, rootMargin: '900px 0px' },
  );
  for (const el of flow.querySelectorAll('.file')) {
    const entry = entries.get(el.dataset.path);
    entry.el = el;
    entry.body = el.querySelector('.body');
    setFolded(entry, entry.seen);
    nearby.observe(el);
  }
  drawBranch(true);
  renderSpine();
  renderList();
  renderProgress();
  const wanted = state.file && entries.has(state.file) ? state.file : null;
  setCurrent(wanted || files[0]?.path || null);
  if (wanted) jumpTo(wanted);
}
function setFolded(entry, folded, smooth = false) {
  if (entry.folded === folded) return;
  entry.fold?.cancel();
  entry.fold = null;
  const moves = smooth && canMove(),
    tall = moves && Math.min(entry.body.offsetHeight, $('flow').clientHeight); // measuring is slow for many files
  entry.folded = folded;
  entry.el.classList.toggle('open', !folded);
  entry.el.querySelector('.fold').setAttribute('aria-expanded', !folded);
  entry.body.hidden = folded;
  if (!folded && !entry.hunks) {
    entry.body.style.minHeight = `${Math.min(entry.file.add + entry.file.del + 8, 60) * 24}px`;
    nearby.unobserve(entry.el);
    nearby.observe(entry.el); // loads it once it is near
  }
  if (!moves) return;
  entry.body.hidden = false;
  const full = folded ? tall : Math.min(entry.body.offsetHeight, $('flow').clientHeight),
    shut = { height: '0px', minHeight: '0px', opacity: 0 },
    open = { height: `${full}px`, minHeight: '0px', opacity: 1 };
  entry.body.style.overflow = 'hidden';
  const fold = (entry.fold = entry.body.animate(folded ? [open, shut] : [shut, open], {
    duration: 300,
    easing: 'cubic-bezier(.3,.9,.3,1)',
  }));
  fold.onfinish = fold.oncancel = () => {
    entry.body.style.overflow = '';
    if (entry.fold === fold) entry.fold = null;
    entry.body.hidden = entry.folded;
  };
}
async function loadEntry(entry, force = false) {
  if (!entry || !app.range || entry.folded || (!force && (entry.hunks || entry.loading))) return;
  const { file, context } = entry,
    { range } = app,
    ignoreSpace = skipsSpaces();
  if (!entry.asked && (file.add + file.del > HEAVY || NOISE.test(file.path)) && !file.binary) {
    entry.body.style.minHeight = '';
    entry.body.innerHTML = `<p>${NOISE.test(file.path) ? 'This is a generated file' : 'This is a large change'}: ${plural(file.add + file.del, 'line')}. <button class="btn" data-act="load">Show the change</button></p>`;
    return;
  }
  entry.loading = true;
  try {
    const text = await app.repo.patch(file, range, { context, ignoreSpace });
    if (range !== app.range) return;
    if (context !== entry.context || ignoreSpace !== skipsSpaces()) return await loadEntry(entry, true); // changed meanwhile
    entry.hunks = parsePatch(text, file.status);
    for (const hunk of entry.hunks) prepareHunk(hunk, file.path);
    paintEntry(entry);
    const target = entries.get(state.file); // a file above it that loads after a jump pushes it away
    if (target && !glideFrame && Date.now() - jumpedAt < 1500 && entry.el.offsetTop < target.el.offsetTop)
      scrollToEntry(target);
  } finally {
    entry.loading = false;
  }
}
function paintEntry(entry) {
  const { file, hunks, body } = entry;
  body.style.minHeight = '';
  if (hunks.length) {
    body.innerHTML = diffTable(hunks, { split: isSplit(), all: entry.all, context: entry.context });
    return;
  }
  if (file.nested) {
    body.innerHTML = '<p>This folder is a git repository of its own. Open it as a repository to read its changes.</p>';
    return;
  }
  body.innerHTML = `<p>${file.binary ? 'This is a binary file, so there is no text to compare.' : file.old !== file.path ? 'Renamed, with the same text.' : skipsSpaces() ? 'Only spaces changed.' : file.status === '?' ? 'There is no text to show. The file is empty, or it is a link to a folder.' : 'No text changed. The file may be empty, or only its permissions changed.'}</p>`;
}
const isSplit = () => state.advanced && state.split && innerWidth > 860;
const skipsSpaces = () => state.advanced && state.ignoreSpace;
function applyLayout() {
  document.body.classList.toggle('simple', !state.advanced);
  $('opt-advanced').checked = state.advanced;
  document.body.classList.toggle('split', isSplit());
  document.body.classList.toggle('wrap', state.wrap || isSplit());
  for (const button of $('layout').children)
    button.setAttribute('aria-pressed', button.dataset.split === String(state.split));
  $('opt-wrap').checked = state.wrap;
  $('opt-space').checked = state.ignoreSpace;
}
function repaint() {
  applyLayout();
  const path = state.file;
  for (const entry of entries.values()) if (entry.hunks) paintEntry(entry);
  if (path && $('flow').scrollTop > 100) scrollToEntry(entries.get(path));
}
function reloadPatches() {
  for (const entry of entries.values()) {
    entry.hunks = null;
    if (!entry.folded) (nearby.unobserve(entry.el), nearby.observe(entry.el));
  }
}

/* ---------- moving around ---------- */
function scrollToEntry(entry) {
  stopGlide();
  jumpedAt = Date.now();
  $('flow').scrollTop = entry.el.offsetTop;
}
let glideFrame = 0;
const stopGlide = () => {
  cancelAnimationFrame(glideFrame);
  glideFrame = 0;
};
// Files load while the page moves, so every frame aims at where the file is now.
function glideTo(entry) {
  stopGlide();
  const flow = $('flow'),
    reach = flow.clientHeight * 1.5,
    gap = entry.el.offsetTop - flow.scrollTop;
  if (!canMove() || Math.abs(gap) < 2) {
    scrollToEntry(entry);
    return;
  }
  if (Math.abs(gap) > reach) flow.scrollTop = entry.el.offsetTop - Math.sign(gap) * reach;
  const from = flow.scrollTop,
    start = performance.now();
  const frame = now => {
    const t = Math.min(1, Math.max(0, now - start) / 480),
      eased = 1 - (1 - t) ** 4;
    jumpedAt = Date.now();
    flow.scrollTop = from + (entry.el.offsetTop - from) * eased;
    glideFrame = t < 1 ? requestAnimationFrame(frame) : 0;
  };
  glideFrame = requestAnimationFrame(frame);
}
for (const kind of ['wheel', 'touchstart', 'pointerdown'])
  $('flow').addEventListener(
    kind,
    () => {
      stopGlide();
      jumpedAt = 0;
    },
    { passive: true },
  );
function jumpTo(path) {
  const entry = entries.get(path);
  if (!entry) return;
  setCurrent(path);
  glideTo(entry);
  busy(async () => {
    await loadEntry(entry);
    if (!glideFrame && state.file === path && Date.now() - jumpedAt < 1500) scrollToEntry(entry);
  });
}
function step(by) {
  const paths = [...entries.keys()],
    next = paths[paths.indexOf(state.file) + by];
  if ($('flow').scrollTop < 20 && by > 0 && paths.indexOf(state.file) === 0) jumpTo(paths[0]);
  else if (next) jumpTo(next);
}
function finishFile() {
  if (!state.file) return;
  const paths = [...entries.keys()],
    at = paths.indexOf(state.file),
    done = !isSeen(state.file);
  setSeen(state.file, done, false);
  const next = done && [...paths.slice(at + 1), ...paths.slice(0, at)].find(path => !isSeen(path));
  if (next) jumpTo(next);
}
function stepCommit(by) {
  const list = (state.commit ? app.whole : app.range?.commits) || [];
  if (!list.length) return;
  const at = list.findIndex(c => c.hash === state.commit),
    next = at < 0 ? (by > 0 ? 0 : list.length - 1) : at + by;
  reviewCommit(list[next]?.hash ?? null);
}
function reviewCommit(hash, file = null) {
  if (!state.commit && app.range) app.whole = app.range.commits;
  Object.assign(state, { commit: hash, file });
  showView('changes');
  return busy(compare);
}
function reviewBranch(name) {
  const base = state.keptBase ?? state.base;
  Object.assign(state, {
    head: name,
    base: base === name ? app.mainline : base,
    keptBase: null,
    commit: null,
    file: null,
    list: 'files',
  });
  $('find').value = '';
  app.whole = null;
  showView('changes');
  return busy(compare);
}
function setCurrent(path) {
  state.file = path;
  for (const row of $('list-files').querySelectorAll('[data-path]')) {
    const on = row.dataset.path === path;
    row.classList.toggle('on', on);
    if (on) keepInView($('list-files'), row);
  }
  const block = path && $('spine').querySelector(`[data-path="${CSS.escape(path)}"]`);
  $('spine-at').hidden = !block;
  if (block) $('spine-at').style.top = `${block.offsetTop + block.offsetHeight / 2}px`;
}
function keepInView(list, row) {
  const outer = list.getBoundingClientRect(),
    inner = row.getBoundingClientRect();
  if (inner.top < outer.top) list.scrollTop -= outer.top - inner.top + 40;
  else if (inner.bottom > outer.bottom) list.scrollTop += inner.bottom - outer.bottom + 40;
}
$('flow').addEventListener(
  'scroll',
  () =>
    requestAnimationFrame(() => {
      if (Date.now() - jumpedAt < 250) return;
      const box = $('flow').getBoundingClientRect(),
        path = document.elementFromPoint(box.left + box.width / 2, box.top + 50)?.closest('.file')?.dataset.path;
      if (path && path !== state.file) setCurrent(path);
    }),
  { passive: true },
);

/* ---------- strip ---------- */
// The right half of a block is added lines, the left half removed ones.
// Heights follow the square root of the changed lines, so that one huge file does not hide the others.
function renderSpine() {
  const spine = $('spine');
  spine.hidden = !entries.size;
  const most = Math.max(1, ...[...entries.values()].flatMap(({ file }) => [file.add, file.del])),
    wide = lines => (lines ? `${(20 + Math.sqrt(lines / most) * 80).toFixed(0)}%` : '0%;min-width:0');
  spine.innerHTML =
    '<i id="spine-at"></i>' +
    [...entries.values()]
      .map(({ file, seen }) => {
        return `<button tabindex="-1" class="${seen ? 'seen' : ''}" data-path="${esc(file.path)}" aria-label="${esc(file.path)}" data-tip="${esc(`${file.path}\n${num(file.add)} added, ${num(file.del)} removed`)}" style="flex-grow:${Math.sqrt(Math.max(1, file.add + file.del)).toFixed(2)};${fileHue(file.path)}"><i class="del" style="--w:${wide(file.del)}"></i><i class="add" style="--w:${wide(file.add)}"></i></button>`;
      })
      .join('');
}

/* ---------- sidebar lists ---------- */
function folderTree(files) {
  const root = { folders: new Map(), files: [] };
  for (const file of files) {
    let node = root;
    for (const part of dirName(file.path).split('/').filter(Boolean)) {
      if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), files: [] });
      node = node.folders.get(part);
    }
    node.files.push(file);
  }
  return root;
}
function treeRows(node, prefix, depth) {
  const pad = level => `style="padding-inline-start:${14 + level * 16}px"`;
  let html = '';
  for (let [name, child] of node.folders) {
    let path = prefix + name;
    while (!child.files.length && child.folders.size === 1) {
      const [[next, inner]] = child.folders;
      name += `/${next}`;
      path += `/${next}`;
      child = inner;
    }
    const shut = shutFolders.has(path);
    html += `<button class="row folder ${shut ? 'shut' : ''}" data-folder="${esc(path)}" aria-expanded="${!shut}" title="${esc(path)}" ${pad(depth)}><i class="fold-mark">${icon('chevron')}</i><span>${esc(name)}</span><i class="leaf" style="${folderHue(path)}"></i></button>`;
    if (!shut) html += treeRows(child, `${path}/`, depth + 1);
  }
  return (
    html +
    node.files
      .map(
        file =>
          `<button class="row ${file.path === state.file ? 'on' : ''} ${isSeen(file.path) ? 'seen' : ''} ${file.status === 'D' ? 'gone' : ''}" data-path="${esc(file.path)}" title="${esc(file.path)}" ${pad(depth)}><i class="tick" style="${fileHue(file.path)}">${tickHtml(isSeen(file.path))}</i><span>${esc(baseName(file.path))}</span>${file.binary ? '<small>binary</small>' : countHtml(file.add, file.del)}</button>`,
      )
      .join('')
  );
}
function reviewable() {
  const locals = new Map(app.refs.filter(ref => ref.kind === 'local').map(ref => [ref.name, ref.hash]));
  return app.refs.filter(
    ref =>
      ref.kind !== 'tag' &&
      ref.name !== state.base &&
      ref.name !== app.mainline &&
      !(ref.kind === 'remote' && locals.get(ref.name.slice(ref.name.indexOf('/') + 1)) === ref.hash),
  );
}
const branchItems = refs =>
  refs
    .map(
      ref =>
        `<button class="item ${ref.name === state.head && !state.commit ? 'on' : ''}" data-branch="${esc(ref.name)}"><b>${esc(ref.name)}</b><small>${esc(ref.author)}, ${ago(ref.time)}</small></button>`,
    )
    .join('');
function renderList() {
  const query = $('find').value.trim(),
    kind = state.list;
  for (const tab of document.querySelectorAll('[data-list]'))
    tab.setAttribute('aria-selected', tab.dataset.list === kind);
  for (const name of ['files', 'commits', 'repo']) $(`list-${name}`).hidden = name !== kind;
  document.querySelector('[data-list=repo]').textContent = state.advanced ? 'Repository' : 'Branches';
  $('find').placeholder =
    kind === 'repo'
      ? state.advanced
        ? 'Filter branches, pull requests, tags'
        : 'Filter branches and pull requests'
      : `Filter ${kind}`;
  if (kind === 'files') {
    const files = [...entries.values()].map(entry => entry.file).filter(file => includesAll(file.path, query));
    $('list-files').innerHTML = files.length
      ? treeRows(folderTree(files), '', 0)
      : `<p class="empty">${entries.size ? 'No changed file has that name.' : 'No changed files.'}</p>`;
  } else if (kind === 'commits') {
    const list = ((state.commit && app.whole) || app.range?.commits || []).filter(c =>
      includesAll(`${c.subject} ${c.author} ${c.hash}`, query),
    );
    $('list-commits').innerHTML =
      `<button class="item ${state.commit ? '' : 'on'}" data-commit=""><b>All changes together</b></button>` +
      list
        .map(
          c =>
            `<button class="item ${c.hash === state.commit ? 'on' : ''}" data-commit="${c.hash}"><b>${esc(c.subject)}</b><small>${esc(c.author)}, ${ago(c.time)}</small></button>`,
        )
        .join('');
  } else {
    loadLists();
    $('list-repo').innerHTML = repositoryHtml(query);
  }
}

/* ---------- events ---------- */
onPick('flow', 'act', (act, event) => {
  const entry = entries.get(event.target.closest('.file')?.dataset.path);
  const actions = {
    fold: () => {
      setFolded(entry, !entry.folded, true);
      busy(() => loadEntry(entry));
      if (entry.folded && entry.el.offsetTop < $('flow').scrollTop) scrollToEntry(entry);
    },
    more: () => {
      entry.context = entry.context < 25 ? 25 : 99999;
      busy(() => loadEntry(entry, true));
    },
    context: () => {
      entry.context = entry.context === 99999 ? 3 : 99999;
      entry.asked = true;
      setFolded(entry, false);
      busy(() => loadEntry(entry, true));
    },
    all: () => {
      entry.all = true;
      paintEntry(entry);
    },
    load: () => {
      entry.asked = true;
      busy(() => loadEntry(entry));
    },
    copy: () =>
      navigator.clipboard.writeText(entry.file.path).then(
        () => toast('Path copied', 2),
        () => toast('The path could not be copied. Select it in the header instead.'),
      ),
    open: () => {
      const path = `${app.repo.root}/${entry.file.path}`;
      app.desktop.shell
        .openPath(path)
        .catch(() => app.desktop.shell.showItemInFolder(path))
        .catch(error => toast(error.message));
    },
    latest: () => busy(async () => reviewCommit(await app.repo.resolve(state.head === WORKTREE ? 'HEAD' : state.head))),
    'whole-range': () => reviewCommit(null),
  };
  actions[act]?.();
});
$('flow').addEventListener('change', event => {
  const file = event.target.closest('.file');
  if (file) setSeen(file.dataset.path, event.target.checked);
});
onPick('flow', 'branch', reviewBranch);
onPick('flow', 'leaf', path => {
  $('tip').hidden = true;
  jumpTo(path);
});
onPick('list-commits', 'commit', hash => reviewCommit(hash || null));
onPick('list-files', 'folder', path => {
  shutFolders.has(path) ? shutFolders.delete(path) : shutFolders.add(path);
  renderList();
});
onPick('list-files', 'path', path => {
  showView('changes');
  jumpTo(path);
  if (innerWidth <= 860) document.body.classList.add('noside');
});
onPick('spine', 'path', jumpTo);
for (const tab of document.querySelectorAll('[data-list]'))
  tab.onclick = () => {
    state.list = tab.dataset.list;
    $('find').value = '';
    renderList();
  };
$('find').oninput = renderList;
const spineSize = new ResizeObserver(() => {
  if ($('spine-at')) setCurrent(state.file);
});
spineSize.observe($('spine'));
let branchWidth = 0;
const branchSize = new ResizeObserver(() => {
  const width = $('flow').clientWidth;
  if (width !== branchWidth) {
    branchWidth = width;
    drawBranch(false);
  }
});
branchSize.observe($('flow'));
