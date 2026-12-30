// Views, the Go to palette, opening repositories and keyboard shortcuts.
const VIEWS = { changes: async () => {}, graph: loadGraph, hotspots: loadHotspots, activity: loadActivity };
const SIMPLE_VIEWS = ['changes', 'graph'];
const hasView = view => view in VIEWS && (state.advanced || SIMPLE_VIEWS.includes(view));
const isOffered = mode => mode !== 'advanced' || state.advanced; // shortcuts and actions
const isMac = /Mac/.test(navigator.platform);

function showView(view) {
  state.view = view;
  document.querySelector('nav').style.setProperty('--at', Object.keys(VIEWS).indexOf(view));
  for (const name of Object.keys(VIEWS)) $(name).hidden = name !== view;
  for (const button of document.querySelectorAll('nav [data-v]'))
    button.dataset.v === view ? button.setAttribute('aria-current', 'page') : button.removeAttribute('aria-current');
  if (location.hash.slice(1) !== view) history.replaceState(null, '', `#${view}`);
}
function go(view) {
  if (!hasView(view)) return;
  showView(view);
  return busy(VIEWS[view]);
}

// The simple view hides what is marked data-adv. Choices made in the advanced view are kept for the next time, without effect here.
function toggleAdvanced() {
  state.advanced = !state.advanced;
  storage.set('advanced', state.advanced);
  if (!state.advanced && state.list === 'commits') {
    state.list = 'files';
    $('find').value = '';
  }
  applyLayout();
  drawBranch(false);
  repaint();
  renderList(); // the bars first, because they move the file that repaint scrolls to
  const whole = [...entries.values()].filter(entry => !state.advanced && entry.context > 25);
  for (const entry of whole) entry.context = 3; // the button that shows the whole file is not in the simple view
  if (state.ignoreSpace || whole.length) reloadPatches();
  go(hasView(state.view) ? state.view : 'changes');
}

/* ---------- repository ---------- */
async function openRepository(next, saved) {
  const info = await next.open(),
    refs = await next.refs();
  if (info.unborn && !refs.length)
    throw new Error(
      `${next.name} has no commits yet, so there is nothing to compare. Make a first commit, then open it again.`,
    );
  Object.assign(app, { repo: next, refs, range: null, stats: null, tree: null, whole: null, stamp: '' }); // no range: the files still on the page belong to the old repository
  forgetLists();
  wholeSections.clear();
  zoom = '';
  shutFolders.clear();
  loadHues(next.root);
  $('open-repo').innerHTML =
    `<b>${esc(next.name)}</b><small>${next.sample ? 'Sample repository' : esc(next.root)}</small>`;
  app.mainline =
    [info.remoteHead, 'origin/main', 'origin/master', 'main', 'master'].find(name =>
      refs.some(ref => ref.name === name),
    ) ||
    refs[0]?.name ||
    'HEAD';
  Object.assign(state, {
    base: app.mainline,
    head: info.unborn ? app.mainline : info.dirty ? WORKTREE : info.branch,
    commit: null,
    file: null,
    list: 'files',
    pull: null,
    keptBase: null,
  });
  $('find').value = '';
  if (saved?.root === next.root) {
    const sides = [saved.base, saved.head].filter(rev => rev !== WORKTREE);
    if (
      await Promise.all(sides.map(rev => next.resolve(rev))).then(
        () => true,
        () => false,
      )
    )
      Object.assign(state, { base: saved.base, head: saved.head });
  }
  if (!next.sample) {
    storage.set('recents', [next.root, ...storage.get('recents', []).filter(path => path !== next.root)].slice(0, 8));
    $('note').hidden = true;
  }
  await compare();
  if (!app.range.files.length) {
    state.list = 'repo';
    renderList();
  }
  await VIEWS[state.view]();
}
async function refresh() {
  const refs = await app.repo.refs();
  forgetLists();
  Object.assign(app, { refs, stats: null, tree: null });
  if (state.commit) app.whole = await app.repo.commits(state).catch(() => app.whole); // compare() reads only the open commit
  renderList();
  await compare();
  await VIEWS[state.view]();
}
async function fetchRemote() {
  $('fetch').disabled = $('opt-fetch').disabled = true;
  $('fetch').textContent = 'Fetching';
  try {
    try {
      await app.repo.fetch();
    } catch (error) {
      await refresh();
      throw error;
    } // the other remotes were still updated
    await refresh();
    toast('Remote branches are up to date', 3);
  } finally {
    $('fetch').disabled = $('opt-fetch').disabled = false;
    $('fetch').textContent = 'Fetch';
  }
}
function swapSides() {
  if (state.head === WORKTREE) {
    toast('The working tree can only be on the left side of the comparison.', 5);
    return;
  }
  Object.assign(state, { base: state.head, head: state.base, commit: null, keptBase: null });
  app.whole = null;
  busy(async () => {
    await compare();
    await VIEWS[state.view]();
  });
}
function showOpener() {
  if (!app.desktop?.childProcess) {
    toast('Opening your own repositories works in the installed app, because a web page cannot run git.', 6);
    return;
  }
  $('recents').innerHTML = storage
    .get('recents', [])
    .map(path => `<button class="row" data-open="${esc(path)}"><span>${esc(path)}</span></button>`)
    .join('');
  $('opener').showModal();
}
function openFolder(folder, saved) {
  if (folder)
    busy(async () => {
      const path = /^~(?=\/|$)/.test(folder) ? folder.replace('~', await app.desktop.os.homedir()) : folder;
      await openRepository(gitRepository(app.desktop, path), saved);
      $('opener').close();
    });
}

/* ---------- palette ---------- */
const palette = { mode: 'all', items: [], at: 0 };
const PROMPTS = {
  all: 'Go to a file, branch or action',
  head: 'Which branch or commit do you want to review?',
  base: 'Compare it with which branch or commit?',
};
const LABELS = { local: 'Local branches', remote: 'Remote branches, as of the last fetch', tag: 'Tags' };
function openPalette(mode) {
  Object.assign(palette, { mode, at: 0 });
  $('palette-q').value = '';
  $('palette-q').placeholder = PROMPTS[mode];
  $('palette-q').setAttribute('aria-label', PROMPTS[mode]);
  renderPalette();
  $('palette').showModal();
  $('palette-q').focus();
}
function paletteItems(query) {
  const { mode } = palette,
    limit = query ? 60 : 100,
    has = text => includesAll(text, query);
  if (mode !== 'all') {
    const working =
      mode === 'head' && !app.repo.sample && has(WORKTREE)
        ? [{ group: 'On disk', label: WORKTREE, run: () => chooseRef(WORKTREE) }]
        : [];
    const refs = Object.keys(LABELS).flatMap(kind =>
      app.refs
        .filter(ref => ref.kind === kind && has(`${ref.name} ${ref.author}`))
        .slice(0, limit)
        .map(ref => ({ group: LABELS[kind], label: ref.name, hint: byline(ref), run: () => chooseRef(ref.name) })),
    );
    refs.sort((a, b) => (b.label === query) - (a.label === query));
    return [
      ...working,
      ...refs,
      ...(query ? [{ group: 'Commit', label: `Use “${query}” as a commit`, run: () => chooseRef(query) }] : []),
    ];
  }
  const files = [...entries.keys()]
    .filter(has)
    .slice(0, query ? 12 : 6)
    .map(path => ({
      group: 'Files in this change',
      label: path,
      run: () => {
        showView('changes');
        jumpTo(path);
      },
    }));
  const branches = reviewable()
    .filter(ref => has(`${ref.name} ${ref.author}`))
    .slice(0, query ? 12 : 6)
    .map(ref => ({ group: 'Review a branch', label: ref.name, hint: byline(ref), run: () => reviewBranch(ref.name) }));
  const pulls = (app.pulls?.items || [])
    .filter(pull => has(pullText(pull)))
    .slice(0, query ? 12 : 4)
    .map(pull => ({
      group: 'Pull requests',
      label: pull.title,
      hint: `#${pull.number}, ${pull.author}`,
      run: () => busy(() => reviewPull(pull)),
    }));
  const actions = [
    ['Review', () => go('changes'), '1'],
    ['History', () => go('graph'), '2'],
    ['Hotspots', () => go('hotspots'), '3', 'advanced'],
    ['Activity', () => go('activity'), '4', 'advanced'],
    ['Refresh', () => busy(refresh), 'r'],
    ['Fetch remote branches', () => busy(fetchRemote)],
    ['Swap the two sides', swapSides, '', 'advanced'],
    ['Switch between unified and split', toggleSplit, 's', 'advanced'],
    [`Switch to the ${state.advanced ? 'simple' : 'advanced'} view`, toggleAdvanced, 'a'],
    ['Open another repository', showOpener],
    ['Keyboard shortcuts', showKeys, '?'],
  ]
    .filter(([label, , , only]) => isOffered(only) && has(label))
    .map(([label, run, hint]) => ({ group: 'Actions', label, hint, run }));
  return [...files, ...pulls, ...branches, ...actions];
}
function renderPalette() {
  palette.items = paletteItems($('palette-q').value.trim());
  palette.at = Math.max(0, Math.min(palette.at, palette.items.length - 1));
  let group = '';
  $('palette-list').innerHTML =
    palette.items
      .map((item, i) => {
        const title = item.group === group ? '' : `<div class="label">${esc(item.group)}</div>`;
        group = item.group;
        return `${title}<button class="row ${i === palette.at ? 'on' : ''}" role="option" aria-selected="${i === palette.at}" tabindex="-1" data-item="${i}"><span>${esc(item.label)}</span>${item.hint ? `<small>${esc(item.hint)}</small>` : ''}</button>`;
      })
      .join('') || '<p class="empty">Nothing matches. Try part of a file or branch name.</p>';
}
function movePalette(by) {
  palette.at = (palette.at + by + palette.items.length) % palette.items.length;
  for (const row of $('palette-list').querySelectorAll('[data-item]')) {
    const on = +row.dataset.item === palette.at;
    row.classList.toggle('on', on);
    row.setAttribute('aria-selected', on);
    if (on) row.scrollIntoView({ block: 'nearest' });
  }
}
function runPalette(index) {
  const item = palette.items[index];
  if (item) {
    $('palette').close();
    item.run();
  }
}
function chooseRef(name) {
  const side = palette.mode;
  busy(async () => {
    if (name !== WORKTREE) await app.repo.resolve(name);
    Object.assign(state, { [side]: name, commit: null, file: null, ...(side === 'base' && { keptBase: null }) });
    app.whole = null;
    await compare();
    await VIEWS[state.view]();
  });
}

/* ---------- shortcuts ---------- */
const mod = isMac ? '⌘' : 'Ctrl ';
const KEYS = [
  [`${mod}K`, 'Go to a file, branch or action'],
  ['j  k', 'Next or previous file'],
  ['v', 'Mark the file as viewed and go to the next one'],
  ['x', 'Fold or unfold the file'],
  [']  [', 'Next or previous commit of the branch'],
  ['s', 'Switch between unified and split', 'advanced'],
  ['a', 'Switch between the simple and the advanced view'],
  ['/', 'Filter the list in the sidebar'],
  ['b', 'Show or hide the sidebar'],
  ['1  2', 'Review, History'],
  ['3  4', 'Hotspots, Activity', 'advanced'],
  ['r', 'Read the repository again'],
];
function showKeys() {
  $('keys-list').innerHTML = KEYS.filter(([, , only]) => isOffered(only))
    .map(([key, what]) => `<dt>${esc(key)}</dt><dd>${esc(what)}</dd>`)
    .join('');
  $('keys').showModal();
}
function toggleSplit() {
  if (!state.advanced) return;
  state.split = !state.split;
  storage.set('split', state.split);
  repaint();
}
function toggleSide() {
  document.body.classList.toggle('noside');
  if (innerWidth > 860) storage.set('noside', document.body.classList.contains('noside'));
}
const foldAll = folded => {
  for (const entry of entries.values()) setFolded(entry, folded);
};
const SHORTCUTS = {
  '?': showKeys,
  '/': () => {
    document.body.classList.remove('noside');
    $('find').focus();
    $('find').select();
  },
  a: toggleAdvanced,
  b: toggleSide,
  r: () => busy(refresh),
  1: () => go('changes'),
  2: () => go('graph'),
  3: () => go('hotspots'),
  4: () => go('activity'),
};
const REVIEW_SHORTCUTS = {
  j: () => step(1),
  k: () => step(-1),
  v: finishFile,
  s: toggleSplit,
  ']': () => stepCommit(1),
  '[': () => stepCommit(-1),
  x: () => {
    const entry = entries.get(state.file);
    if (entry) {
      setFolded(entry, !entry.folded, true);
      busy(() => loadEntry(entry));
    }
  },
};
addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (!document.querySelector('dialog[open]')) openPalette('all');
    return;
  }
  if (event.key === 'Escape' && event.target.matches('#find')) {
    event.target.value = '';
    renderList();
    event.target.blur();
  }
  const typed = event.altKey && '[]'.includes(event.key); // many keyboards, such as French ones, need Option or AltGr for these two
  if (
    (!typed && (event.metaKey || event.ctrlKey || event.altKey)) ||
    event.target.matches('input:not([type=checkbox]),select') ||
    document.querySelector('dialog[open]')
  )
    return;
  const act = SHORTCUTS[event.key] || (state.view === 'changes' && REVIEW_SHORTCUTS[event.key]);
  if (act) {
    event.preventDefault();
    act();
  }
});

/* ---------- desktop ---------- */
function drawIcon() {
  const canvas = document.createElement('canvas'),
    pen = canvas.getContext('2d');
  canvas.width = canvas.height = 256;
  pen.beginPath();
  pen.roundRect(0, 0, 256, 256, 58);
  pen.fillStyle = '#2747d8';
  pen.fill();
  for (const [x, up, down, color] of [
    [48, 62, 22, '#7fe0cd'],
    [104, 104, 40, '#fff'],
    [160, 82, 14, '#ffc56b'],
  ]) {
    // bars of a change: added above the axis, removed below
    pen.fillStyle = color;
    pen.beginPath();
    pen.roundRect(x, 160 - up, 48, up, 8);
    pen.fill();
    pen.globalAlpha = 0.55;
    pen.beginPath();
    pen.roundRect(x, 168, 48, down, 8);
    pen.fill();
    pen.globalAlpha = 1;
  }
  return canvas.toDataURL('image/png');
}
async function connectDesktop() {
  const desktop = (app.desktop = (await window.claude?.use?.('desktop')) ?? null),
    button = $('note-go');
  if (desktop?.childProcess) {
    desktop.app.dock.setIcon(drawIcon()).catch(console.error);
    const platform = await desktop.os.platform().catch(() => '');
    const frame = { width: 1360, height: 880, minWidth: 720, minHeight: 520 };
    desktop.window
      .setOptions(platform === 'darwin' ? { ...frame, titleBarStyle: 'hiddenInset', dragHeight: 30 } : frame)
      .then(({ applied }) => {
        document.body.classList.toggle('mac', platform === 'darwin' && applied === 'now');
      })
      .catch(console.error);
    $('browse').hidden = platform !== 'darwin';
    button.textContent = 'Open your repository';
    button.hidden = false;
    button.onclick = showOpener;
    const last = storage.get('last', null);
    if (last && (await desktop.permissions.state('full-access').catch(() => '')) === 'granted')
      openFolder(last.root, last);
    return;
  }
  const offer = status => {
    if (status === 'opened' || status === 'cancelled') return;
    const open = status === 'installed' && desktop.install.open;
    if (!open && status !== 'available') {
      $('note-text').textContent =
        'You are looking at a made-up sample repository. To read your own, open this page in the Claude desktop app and choose Install as app.';
      button.hidden = true;
      return;
    }
    $('note-text').textContent = 'You are looking at a made-up sample repository. The installed app reads your own.';
    button.textContent = open ? 'Open the app' : 'Install as app';
    button.hidden = false;
    button.onclick = () => desktop.install[open ? 'open' : 'request']().then(offer, error => toast(error.message));
  };
  offer(await desktop?.install?.state().catch(() => 'unavailable'));
}

/* ---------- events ---------- */
$('toggle-side').innerHTML = icon('side');
$('swap').innerHTML = icon('swap');
$('options').firstElementChild.innerHTML = icon('dots');
$('palette-key').textContent = `${mod}K`;
for (const button of document.querySelectorAll('nav [data-v]'))
  (button.insertAdjacentHTML('afterbegin', icon(button.dataset.v)), (button.onclick = () => go(button.dataset.v)));
$('toggle-side').onclick = $('shade').onclick = toggleSide;
$('pick-head').onclick = () => openPalette('head');
$('pick-base').onclick = () => openPalette('base');
$('open-palette').onclick = () => openPalette('all');
$('swap').onclick = swapSides;
$('refresh').onclick = () => busy(refresh);
$('fetch').onclick = () => busy(fetchRemote);
onPick('layout', 'split', split => {
  if (String(state.split) !== split) toggleSplit();
});
$('options').ontoggle = () => {
  $('tip').hidden = true;
};
$('opt-advanced').onchange = toggleAdvanced;
$('opt-fetch').onclick = () => busy(fetchRemote);
$('opt-wrap').onchange = () => {
  state.wrap = $('opt-wrap').checked;
  storage.set('wrap', state.wrap);
  applyLayout();
};
$('opt-space').onchange = () => {
  state.ignoreSpace = $('opt-space').checked;
  reloadPatches();
};
$('opt-fold').onclick = () => foldAll(true);
$('opt-unfold').onclick = () => foldAll(false);
$('opt-unsee').onclick = () =>
  setSeenAll(
    [...entries.values()].filter(entry => entry.seen),
    false,
  );
$('opt-keys').onclick = showKeys;
addEventListener('click', event => {
  if ($('options').open && (!event.target.closest('#options') || event.target.closest('#options button')))
    $('options').open = false;
});
$('palette-q').oninput = () => {
  palette.at = 0;
  renderPalette();
};
$('palette-q').onkeydown = event => {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (palette.items.length) movePalette(event.key === 'ArrowDown' ? 1 : -1);
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    runPalette(palette.at);
  }
};
onPick('palette-list', 'item', index => runPalette(+index));
for (const dialog of document.querySelectorAll('dialog'))
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
$('open-repo').onclick = showOpener;
$('open-form').onsubmit = event => {
  event.preventDefault();
  openFolder($('open-path').value.trim());
};
onPick('recents', 'open', path => openFolder(path));
// "activate" brings the picker in front of this window.
const CHOOSE_FOLDER = `osascript -e 'tell me to activate' -e 'POSIX path of (choose folder with prompt "Choose a git repository")'`;
$('browse').onclick = () =>
  busy(async () => {
    $('browse').disabled = true;
    $('browse').textContent = 'Opening…'; // macOS takes a few seconds
    try {
      const { stdout, stderr, code } = await app.desktop.childProcess.exec(CHOOSE_FOLDER);
      if (code === 0) openFolder(stdout.trim());
      else if (!stderr.includes('-128'))
        throw new Error(`The folder picker did not open. Type the path instead. ${stderr.trim()}`); // -128: cancelled
    } finally {
      $('browse').disabled = false;
      $('browse').textContent = 'Choose folder';
    }
  });
addEventListener('hashchange', () => {
  const view = location.hash.slice(1);
  if (view === state.view) return;
  hasView(view) ? go(view) : showView(state.view);
});
addEventListener('focus', debounce(checkForChanges, 800));
const setSideWidth = width => document.body.style.setProperty('--side', `${Math.max(230, Math.min(560, width))}px`);
setSideWidth(storage.get('sideWidth', 308));
$('grip').onpointerdown = event => {
  $('grip').setPointerCapture(event.pointerId);
  $('grip').classList.add('on');
  $('grip').onpointermove = move => setSideWidth(move.clientX);
  $('grip').onpointerup = () => {
    $('grip').onpointermove = null;
    $('grip').classList.remove('on');
    storage.set('sideWidth', $('side').offsetWidth);
  };
};
let wasNarrow = innerWidth <= 860;
addEventListener(
  'resize',
  debounce(() => {
    const narrow = innerWidth <= 860;
    if (narrow !== wasNarrow) {
      wasNarrow = narrow;
      document.body.classList.toggle('noside', narrow || storage.get('noside', false));
      repaint();
    }
  }, 120),
);

document.body.classList.toggle('noside', wasNarrow || storage.get('noside', false));
applyLayout();
showView(hasView(location.hash.slice(1)) ? location.hash.slice(1) : 'changes');
busy(() => openRepository(app.repo)).then(() => busy(connectDesktop));
