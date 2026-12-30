// The Repository list of the sidebar: pull requests, branches, worktrees, tags and stashes.
const SECTIONS = {
  pulls: { title: 'Pull requests', row: pullRow },
  local: { title: 'Local branches', row: branchRow },
  remote: { title: 'Remote branches', row: branchRow },
  worktrees: { title: 'Worktrees', row: worktreeRow },
  tag: { title: 'Tags', row: tagRow },
  stashes: { title: 'Stashes', row: stashRow },
};
const SIMPLE_SECTIONS = ['pulls', 'local'];
const FEW = 8,
  MANY = 300; // rows of a section at first, and at most
const READ_AT_MOST = 200; // pull requests and stashes
const shutSections = new Set(storage.get('shutSections', ['tag', 'stashes'])),
  wholeSections = new Set();

/* ---------- loading ---------- */
// Read when the list is first shown, and again after a refresh or a fetch.
function forgetLists() {
  app.lists = app.pulls = null;
}
function loadLists() {
  const { repo } = app;
  const showAgain = () => {
    if (repo === app.repo && state.list === 'repo') renderList();
  };
  if (!app.lists) {
    const lists = (app.lists = { tracking: new Map(), worktrees: null, stashes: null, failed: false });
    busy(() =>
      repo
        .lists()
        .then(
          found => Object.assign(lists, found),
          error => {
            lists.failed = true;
            throw error;
          },
        )
        .finally(showAgain),
    );
  }
  if (!app.pulls) {
    const pulls = (app.pulls = { items: null, problem: null });
    repo
      .pulls()
      .then(
        items => {
          pulls.items = items;
        },
        problem => {
          pulls.problem = problem;
        },
      )
      .finally(showAgain);
  }
}

/* ---------- rows ---------- */
const byline = ref => `${ref.author ? `${ref.author}, ` : ''}${ago(ref.time)}`;
const isShown = name => !state.commit && state.head === name;

// One line: a name with its age.
function lineHtml({ ref, name, time, steps = '', tip, on, current }) {
  return `<button class="row ref-row ${on ? 'on' : ''} ${current ? 'current' : ''}" data-ref="${esc(ref)}" data-tip="${esc(tip)}"><span>${esc(name)}</span>${steps && `<small class="steps">${steps}</small>`}<small>${shortAge(time)}</small></button>`;
}
// Two lines: a title with a note below it.
function noteHtml({ ref, title, note, tip, on, disabled }) {
  return `<button class="item ${on ? 'on' : ''}" data-ref="${esc(ref)}" data-tip="${esc(tip)}" ${disabled ? 'disabled' : ''}><b>${esc(title)}</b><small>${esc(note)}</small></button>`;
}

function trackingText({ upstream, gone, ahead, behind }) {
  if (!upstream) return 'Not pushed yet';
  if (gone) return `${upstream} was deleted`;
  if (!ahead && !behind) return `Same as ${upstream}`;
  return `${num(ahead)} to push, ${num(behind)} to pull, compared with ${upstream}`;
}
function branchRow(ref) {
  const row = { ref: `branch:${ref.name}`, name: ref.name, time: ref.time, on: isShown(ref.name) },
    tip = [ref.name, byline(ref)];
  const track = ref.kind === 'local' && app.lists.tracking.get(ref.name);
  if (!track) return lineHtml({ ...row, tip: tip.join('\n') });
  if (track.current) tip.push('Checked out here');
  tip.push(trackingText(track));
  const steps = [track.ahead && `↑${num(track.ahead)}`, track.behind && `↓${num(track.behind)}`]
    .filter(Boolean)
    .join(' ');
  return lineHtml({ ...row, steps, current: track.current, tip: tip.join('\n') });
}
function tagRow(ref) {
  return lineHtml({
    ref: `tag:${ref.name}`,
    name: ref.name,
    time: ref.time,
    on: isShown(ref.name),
    tip: `${ref.name}\n${byline(ref)}`,
  });
}
const pullText = pull => `#${pull.number} ${pull.title} ${pull.author} ${pull.head} ${pull.base}`; // what a search looks at
const REVIEWS = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested' };
function pullRow(pull) {
  const note = [`#${pull.number} by ${pull.author}`, pull.draft && 'draft', REVIEWS[pull.review]]
    .filter(Boolean)
    .join(', ');
  return noteHtml({
    ref: `pull:${pull.number}`,
    title: pull.title,
    note,
    on: shownPull()?.number === pull.number,
    tip: `${pull.head} into ${pull.base}\nUpdated ${ago(pull.time)}`,
  });
}
function worktreeRow(tree) {
  const here = tree.path === app.repo.root,
    place = tree.branch || `At commit ${short(tree.hash)}`;
  const note = tree.missing
    ? 'Its folder is missing'
    : [place, here && 'open now', tree.locked && 'locked'].filter(Boolean).join(', ');
  return noteHtml({
    ref: `worktree:${tree.path}`,
    title: baseName(tree.path),
    note,
    on: here && isShown(WORKTREE),
    disabled: tree.missing,
    tip: tree.path,
  });
}
function stashRow(stash) {
  return noteHtml({
    ref: `stash:${stash.hash}`,
    title: stash.message,
    note: `${stash.branch ? `On ${stash.branch}, ` : ''}${ago(stash.time)}`,
    on: state.commit === stash.hash,
    tip: 'Read the stashed changes',
  });
}

/* ---------- the list ---------- */
const hintHtml = text => `<p class="hint">${text}</p>`;
function pullProblem({ reason, host, message }) {
  const signIn = `<code>gh auth login${host && host !== 'github.com' ? ` --hostname ${esc(host)}` : ''}</code>`,
    again = '<button class="btn" data-again>Try again</button>';
  switch (reason) {
    case 'missing':
      return hintHtml(
        `Pull requests come from GitHub’s command line tool. Install it in Terminal, then sign in:<code>brew install gh</code>${signIn}${again}`,
      );
    case 'signin':
      return hintHtml(`Sign in to GitHub in Terminal to list pull requests:${signIn}${again}`);
    case 'elsewhere':
      return hintHtml(esc(message));
    default:
      return hintHtml(esc(message.slice(0, 300)) + again);
  }
}
// The items of each section that match the filter, or undefined while they load.
function sectionItems(query) {
  const { lists, pulls } = app,
    matching = (items, words) => items?.filter(item => includesAll(words(item), query));
  const refs = kind =>
    matching(
      app.refs.filter(ref => ref.kind === kind),
      ref => `${ref.name} ${ref.author}`,
    );
  const isCurrent = ref => Boolean(lists.tracking.get(ref.name)?.current);
  return {
    pulls: matching(pulls.items, pullText),
    local: refs('local').sort((a, b) => isCurrent(b) - isCurrent(a)),
    remote: refs('remote'),
    worktrees: matching(lists.worktrees, tree => `${tree.path} ${tree.branch}`),
    tag: refs('tag'),
    stashes: matching(lists.stashes, stash => `${stash.message} ${stash.branch}`),
  };
}
function sectionBody(kind, items, query) {
  if (kind === 'pulls' && app.pulls.problem) return pullProblem(app.pulls.problem);
  if (!items)
    return hintHtml(
      app.lists.failed && kind !== 'pulls' ? 'This list could not be read. Press r to try again.' : 'Loading…',
    );
  if (!items.length) return hintHtml(`No ${kind === 'pulls' ? 'open ' : ''}${SECTIONS[kind].title.toLowerCase()}`);
  const whole = query || wholeSections.has(kind),
    limit = whole ? MANY : FEW,
    left = items.length - limit;
  const rows = items.slice(0, limit).map(SECTIONS[kind].row).join('');
  if (left <= 0) return rows;
  return (
    rows +
    (whole
      ? hintHtml(`${num(left)} more. Filter to find them.`)
      : `<button class="row more" data-whole="${kind}"><span>Show ${num(left)} more</span></button>`)
  );
}
function sectionHtml(kind, items, query) {
  if (query && !items?.length) return '';
  const shut = !query && shutSections.has(kind);
  const more = (kind === 'pulls' || kind === 'stashes') && items?.length >= READ_AT_MOST ? '+' : '';
  return `<div class="group"><h3><button class="row folder ${shut ? 'shut' : ''}" data-section="${kind}" aria-expanded="${!shut}"><i class="fold-mark">${icon('chevron')}</i><span>${SECTIONS[kind].title}</span>${items ? `<small>${num(items.length)}${more}</small>` : ''}</button></h3>${shut ? '' : sectionBody(kind, items, query)}</div>`;
}
function repositoryHtml(query) {
  const working =
    !app.repo.sample && includesAll(WORKTREE, query)
      ? noteHtml({
          ref: `branch:${WORKTREE}`,
          title: WORKTREE,
          note: 'Changes on disk, committed or not',
          on: isShown(WORKTREE),
          tip: app.repo.root,
        })
      : '';
  const sections = Object.entries(sectionItems(query))
    .filter(([kind]) => state.advanced || SIMPLE_SECTIONS.includes(kind))
    .map(([kind, items]) => sectionHtml(kind, items, query))
    .join('');
  return (
    working + sections ||
    `<p class="empty">${state.advanced ? 'Nothing in this repository' : 'No local branch or pull request'} has that name.</p>`
  );
}

/* ---------- choosing ---------- */
// A pull request or a tag brings its own base. The base chosen before comes back with the next branch.
function reviewSides(base, head, pull = null) {
  Object.assign(state, {
    keptBase: state.keptBase ?? state.base,
    base,
    head,
    pull,
    commit: null,
    file: null,
    list: 'files',
  });
  $('find').value = '';
  app.whole = null;
  showView('changes');
  return compare();
}
const shownPull = () =>
  state.pull && state.head === state.pull.headRev && state.base === state.pull.baseRev ? state.pull : null;
async function reviewPull(pull) {
  const { repo } = app,
    run = compareRun,
    movedOn = () => repo !== app.repo || run !== compareRun; // something else was chosen meanwhile
  const remoteBranch = name => app.refs.find(ref => ref.kind === 'remote' && ref.name === `${pull.remote}/${name}`);
  let { hash } = pull;
  const isHere =
    remoteBranch(pull.base) &&
    (await repo.resolve(hash).then(
      () => true,
      () => false,
    ));
  if (!isHere) {
    toast(`Getting pull request #${pull.number}`, 60);
    try {
      hash = await repo.fetchPull(pull);
    } finally {
      $('toast').hidden = true;
    }
    const refs = await repo.refs();
    if (repo === app.repo) Object.assign(app, { refs, lists: null });
  }
  if (movedOn()) return;
  const head = remoteBranch(pull.head),
    headRev = !pull.fork && head?.hash === hash ? head.name : hash;
  const baseRev = remoteBranch(pull.base)?.name || pull.base;
  await reviewSides(baseRev, headRev, { ...pull, headRev, baseRev });
}
// A tag is read as a release: what changed since the version before it, among tags with the same kind of name.
function reviewTag(name) {
  const family = text => text.replace(/\d+/g, '#'),
    rev = tag => (app.refs.some(ref => ref.kind === 'local' && ref.name === tag) ? `tags/${tag}` : tag);
  const tags = app.refs
    .filter(ref => ref.kind === 'tag' && family(ref.name) === family(name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  const at = tags.findIndex(ref => ref.name === name),
    before = tags[at - 1];
  return before ? reviewSides(rev(before.name), rev(name)) : reviewCommit(tags[at].hash);
}
function openWorktree(path) {
  if (path === app.repo.root) return reviewBranch(WORKTREE);
  if (app.repo.sample) return reviewBranch(app.lists.worktrees.find(tree => tree.path === path).branch);
  showView('changes');
  return openRepository(gitRepository(app.desktop, path));
}
const CHOOSE = {
  branch: reviewBranch,
  pull: number => reviewPull(app.pulls.items.find(pull => pull.number === +number)),
  worktree: openWorktree,
  tag: reviewTag,
  stash: reviewCommit,
};
onPick('list-repo', 'ref', ref => {
  const [, kind, id] = /^(\w+):([\s\S]*)$/.exec(ref);
  $('tip').hidden = true;
  busy(() => CHOOSE[kind](id));
});
onPick('list-repo', 'section', kind => {
  shutSections.has(kind) ? shutSections.delete(kind) : shutSections.add(kind);
  storage.set('shutSections', [...shutSections]);
  renderList();
});
onPick('list-repo', 'whole', kind => {
  wholeSections.add(kind);
  renderList();
});
onPick('list-repo', 'again', () => {
  app.pulls = null;
  renderList();
});
