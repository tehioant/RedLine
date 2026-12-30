// The History view: the commit graph, with the default branch as a thicker line in the middle. Selecting a commit lights up its line back through first parents.
const LANE = 20,
  MAX_LANES = 12;
const laneHue = lane => `style="--c:var(--h${[1, 0, 3, 2, 6, 4, 7, 5, 9, 8][lane % 10]})"`;
let commits = [],
  trunk = new Set(),
  trunkRefs = null,
  logCount = 400,
  graphRun = 0,
  infoRun = 0;

// The commits of the default branch itself, without those that came in through merges.
// Commits of the local branch that are not pushed yet count too.
async function loadTrunk() {
  const { repo, mainline, refs } = app;
  if (refs === trunkRefs) return trunk; // read again only when the branches were
  const local = mainline.slice(mainline.indexOf('/') + 1);
  const line = async name => new Set(await repo.firstParents(name).catch(() => []));
  const remote = refs.find(ref => ref.kind === 'remote' && ref.name === mainline);
  if (remote && refs.some(ref => ref.kind === 'local' && ref.name === local)) {
    const ahead = await line(local);
    if (ahead.has(remote.hash)) return ahead;
  }
  return line(mainline);
}
async function loadGraph() {
  const run = ++graphRun;
  const filter = {
    scope: $('g-scope').value,
    base: state.base,
    head: state.head,
    text: $('g-text').value.trim(),
    author: '',
    path: '',
    days: '0',
    count: logCount,
  };
  if (state.advanced)
    Object.assign(filter, {
      author: $('g-author').value.trim(),
      path: $('g-path').value.trim(),
      days: $('g-since').value,
    }); // a filter that is not on the page must not hide commits
  const { refs } = app;
  const [result, line] = await Promise.all([app.repo.log(filter), loadTrunk()]);
  if (run !== graphRun) return;
  trunk = line;
  trunkRefs = refs;
  const loaded = new Set(result.map(c => c.hash)),
    sparse = filter.text || filter.author || +filter.days || app.repo.sample;
  commits = result.map(c => ({ ...c, parents: sparse ? c.parents.filter(p => loaded.has(p)) : c.parents }));
  renderGraph();
}
// Lane 0 is kept for the default branch. Every lane holds the commit that its line leads to.
function layoutLanes(list) {
  let lanes = [null];
  const freeLane = () => {
    const lane = lanes.indexOf(null, 1);
    return lane < 0 ? lanes.length : lane;
  };
  return list.map(commit => {
    const before = [...lanes],
      onTrunk = trunk.has(commit.hash);
    let at = onTrunk ? 0 : lanes.indexOf(commit.hash);
    if (at < 0) at = freeLane();
    lanes = lanes.map(hash => (hash === commit.hash ? null : hash));
    if (at === lanes.length) lanes.push(null);
    const targets = commit.parents.map((parent, i) => {
      const goesOn = i === 0 && (!onTrunk || trunk.has(parent)); // a filter can leave a merge with only the branch it merged
      let lane = goesOn && onTrunk ? 0 : lanes.indexOf(parent);
      if (lane < 0) lane = goesOn ? at : freeLane();
      lanes[lane] = parent;
      return { lane, parent };
    });
    while (lanes.length > 1 && lanes[lanes.length - 1] === null) lanes.pop();
    return { commit, at, before, after: [...lanes], targets };
  });
}
function renderGraph() {
  const ROW = state.advanced ? 52 : 60,
    rows = layoutLanes(commits),
    M = ROW / 2,
    own = new Set(((state.commit && app.whole) || app.range?.commits || []).map(c => c.hash)),
    tags = new Map();
  // Lanes 1, 3, 5… go to the right of the default branch, lanes 2, 4, 6… to its left. The last two take what does not fit.
  const column = lane => {
    const shown = lane < MAX_LANES ? lane : MAX_LANES - 1 - (lane % 2);
    return shown % 2 ? (shown + 1) / 2 : -shown / 2;
  };
  const lanesOf = row => [row.at, ...row.before.keys(), ...row.after.keys()];
  const middle = rows.reduce((most, row) => Math.max(most, ...lanesOf(row).map(lane => -column(lane))), 1),
    x = lane => (middle + column(lane)) * LANE + 14;
  const widthOf = row => Math.max(...lanesOf(row).map(x)) + 18;
  const chosen = $('rows').querySelector('.on')?.dataset.hash;
  for (const ref of app.refs) tags.set(ref.hash, [...(tags.get(ref.hash) || []), ref]);
  $('rows').innerHTML =
    rows
      .map(row => {
        const { commit, at, before, after, targets } = row;
        let lines = '',
          trunkLines = '';
        const draw = (lane, isTrunk, attributes) => {
          const path = `<path ${laneHue(lane)} class="${isTrunk ? 'trunk' : ''}" ${attributes}/>`;
          if (isTrunk) trunkLines += path;
          else lines += path;
        };
        before.forEach((hash, lane) => {
          if (!hash) return;
          const d =
            hash === commit.hash
              ? `M${x(lane)} 0C${x(lane)} ${M * 0.7} ${x(at)} ${M * 0.3} ${x(at)} ${M}`
              : `M${x(lane)} 0V${after[lane] === hash ? ROW : M}`;
          draw(lane, lane === 0, `d="${d}" data-lane="${lane}" data-to="${hash}"`);
        });
        for (const { lane, parent } of targets)
          draw(
            Math.max(lane, at),
            lane === 0 && at === 0,
            `d="M${x(at)} ${M}C${x(at)} ${M * 1.7} ${x(lane)} ${M * 1.3} ${x(lane)} ${ROW}" data-from="${commit.hash}" data-lane="${lane}" data-to="${parent}"`,
          );
        const named = tags.get(commit.hash) || [];
        const chips =
          named
            .slice(0, 2)
            .map(
              ref =>
                `<span class="tag ${ref.name === state.head ? 'h' : ''}" ${laneHue(at)} title="${esc(ref.name)}">${esc(ref.name)}</span>`,
            )
            .join('') +
          (named.length > 2
            ? `<span class="tag" ${laneHue(at)} title="${esc(
                named
                  .slice(2)
                  .map(ref => ref.name)
                  .join('\n'),
              )}">+${named.length - 2}</span>`
            : '');
        return `<button class="r" data-hash="${commit.hash}"><svg width="${widthOf(row)}" height="${ROW}" aria-hidden="true">${lines}${trunkLines}<circle ${laneHue(at)} class="${own.has(commit.hash) ? 'in' : ''} ${at === 0 ? 'trunk' : ''}" cx="${x(at)}" cy="${M}" r="${commit.parents.length > 1 ? 5 : 7}"/></svg><span class="s">${chips}<span>${esc(commit.subject)}</span></span><span class="by" data-tip="${esc(commit.author)}">${faceHtml(commit.author)}<small>${esc(commit.author)}</small></span><small>${ago(commit.time)}</small></button>`;
      })
      .join('') +
      (commits.length >= logCount
        ? '<p class="empty"><button class="btn" id="older">Load older commits</button></p>'
        : '') || '<p class="empty">No commit matches these filters. Clear one to see more.</p>';
  if ($('older'))
    $('older').onclick = () => {
      logCount += 600;
      busy(loadGraph);
    };
  if (!commits.length) {
    $('info').innerHTML = '';
    return;
  }
  const kept = commits.some(c => c.hash === chosen);
  busy(() => showCommit(kept ? chosen : commits[0].hash));
  if (kept) $('rows').querySelector('.on').scrollIntoView({ block: 'nearest' });
}
function lightLine(hash) {
  const position = new Map(commits.map((c, i) => [c.hash, i])),
    childOf = new Map();
  for (let at = hash; position.has(at);) {
    const parent = commits[position.get(at)].parents[0];
    if (!parent || childOf.has(parent)) break;
    childOf.set(parent, at);
    at = parent;
  }
  const laneTo = new Map(); // several lanes can lead to one commit: only the one the line took lights up
  for (const row of $('rows').querySelectorAll('.r')) {
    row.classList.toggle('on', row.dataset.hash === hash);
    for (const path of row.querySelectorAll('path')) {
      const { from, to, lane } = path.dataset;
      path.classList.toggle('lit', from ? childOf.get(to) === from : laneTo.get(to) === lane);
    }
    const down = row.querySelector('.lit[data-from]');
    if (down) laneTo.set(down.dataset.to, down.dataset.lane);
  }
}
async function showCommit(hash) {
  const run = ++infoRun,
    commit = commits.find(c => c.hash === hash);
  lightLine(hash);
  const { body, files } = await app.repo.commit(hash);
  if (run !== infoRun) return;
  const message = body.split('\n').slice(1).join('\n').trim();
  $('info').innerHTML =
    `<h2>${esc(commit.subject)}</h2><p class="by">${faceHtml(commit.author)}<span>${esc(commit.author)}, ${esc(new Date(commit.time * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }))}</span></p><p>${commit.parents.length > 1 ? 'Merge ' : 'Commit '}${hash.slice(0, 12)}</p>
    <div class="acts"><button class="btn main" data-info="review">Review this commit</button><button class="btn" data-info="base" data-adv>Compare from here</button><button class="btn" data-info="head" data-adv>Compare up to here</button></div>
    ${message ? `<pre>${esc(message)}</pre>` : ''}<h2 class="files">${plural(files.length, 'file')}</h2>${files
      .slice(0, 300)
      .map(
        file =>
          `<button class="row" data-file="${esc(file.path)}" title="${esc(file.path)}"><i class="leaf" style="${fileHue(file.path)}"></i><span>${esc(file.path)}</span>${countHtml(file.add, file.del)}</button>`,
      )
      .join('')}`;
}
onPick('rows', 'hash', hash => busy(() => showCommit(hash)));
onPick('info', 'file', path => reviewCommit($('rows').querySelector('.on').dataset.hash, path));
onPick('info', 'info', action => {
  const { hash } = $('rows').querySelector('.on').dataset;
  if (action === 'review') {
    reviewCommit(hash);
    return;
  }
  Object.assign(state, {
    [action]: short(hash),
    commit: null,
    file: null,
    ...(action === 'base' && { keptBase: null }),
  });
  app.whole = null;
  showView('changes');
  busy(compare);
});
$('rows').addEventListener('keydown', event => {
  const by = { ArrowDown: 1, ArrowUp: -1 }[event.key],
    rows = [...$('rows').querySelectorAll('.r')],
    next = by && rows[rows.indexOf(document.activeElement) + by];
  if (next) {
    event.preventDefault();
    next.focus();
    next.click();
  }
});
for (const id of ['g-text', 'g-author', 'g-path'])
  $(id).addEventListener(
    'input',
    debounce(() => {
      logCount = 400;
      busy(loadGraph);
    }),
  );
for (const id of ['g-scope', 'g-since'])
  $(id).onchange = () => {
    logCount = 400;
    busy(loadGraph);
  };
