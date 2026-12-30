// The Hotspots and Activity views, which read the same history.
let zoom = '',
  hotRun = 0,
  actRun = 0,
  measure = 'commits';

// Reading takes a while. What comes back counts only if the repository was not switched or read again, and the same side and period are still chosen.
function watchChoice() {
  const { refs } = app,
    { head } = state,
    days = $('h-days').value;
  return () => refs === app.refs && head === state.head && days === $('h-days').value;
}
async function loadStats(days, target) {
  const key = `${state.head}|${days}`,
    isWanted = watchChoice();
  if (app.stats?.key === key) return;
  target.textContent = 'Reading the history';
  const list = await app.repo.stats(days, state.head, length => {
    if (isWanted() && app.stats?.key !== key)
      target.textContent = `Reading the history: ${(length / 1e6).toFixed(1)} MB so far`;
  });
  if (isWanted()) app.stats = { key, days: +days, list };
}
function pathTotals() {
  const { stats } = app;
  if (stats.totals) return stats.totals;
  const totals = new Map();
  for (const commit of stats.list) {
    const touched = new Set();
    for (const [add, del, path] of commit.files) {
      const parts = path.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const key = parts.slice(0, i).join('/'),
          total = totals.get(key) || { commits: 0, churn: 0 };
        total.churn += add + del;
        if (!touched.has(key)) {
          touched.add(key);
          total.commits++;
        }
        totals.set(key, total);
      }
    }
  }
  return (stats.totals = totals);
}

/* ---------- hotspots ---------- */
function squarify(items, x, y, width, height) {
  const boxes = [],
    total = items.reduce((sum, item) => sum + item.value, 0);
  if (!total || width <= 0 || height <= 0) return boxes;
  const scale = (width * height) / total,
    queue = items.filter(item => item.value > 0).sort((a, b) => b.value - a.value);
  const worst = (first, last, sum, side) =>
    Math.max((side * side * first) / (sum * sum), (sum * sum) / (side * side * last));
  for (let i = 0; i < queue.length;) {
    const side = Math.min(width, height),
      row = [queue[i].value * scale];
    let sum = row[0],
      end = i + 1;
    for (; end < queue.length; end++) {
      const area = queue[end].value * scale;
      if (worst(row[0], area, sum + area, side) > worst(row[0], row[row.length - 1], sum, side)) break;
      row.push(area);
      sum += area;
    }
    const depth = sum / side,
      wide = width >= height;
    let offset = 0;
    row.forEach((area, k) => {
      const length = area / depth;
      boxes.push(
        wide
          ? { item: queue[i + k], x, y: y + offset, w: depth, h: length }
          : { item: queue[i + k], x: x + offset, y, w: length, h: depth },
      );
      offset += length;
    });
    if (wide) {
      x += depth;
      width -= depth;
    } else {
      y += depth;
      height -= depth;
    }
    i = end;
  }
  return boxes;
}
// Folders with their children inside, as boxes given by their centre and size.
function treemap(items, inside, width, height) {
  const boxed = ({ item, x, y, w, h }) => ({
    item,
    x: x + (w - 4) / 2,
    y: y + (h - 4) / 2,
    w: w - 4,
    h: h - 4,
    children: [],
  });
  return squarify(items, 0, 0, width, height).map(outer => {
    const cell = boxed(outer);
    if (outer.item.folder && outer.w > 90 && outer.h > 90)
      cell.children = squarify(inside(outer.item), outer.x + 6, outer.y + 30, outer.w - 12, outer.h - 36)
        .map(boxed)
        .filter(c => c.w > 0 && c.h > 0);
    return cell;
  });
}
const place = c =>
  `left:${(c.x - c.w / 2).toFixed(1)}px;top:${(c.y - c.h / 2).toFixed(1)}px;width:${c.w.toFixed(1)}px;height:${c.h.toFixed(1)}px`;
const HEAT = [14, 28, 42, 74, 88, 100]; // the step in the middle keeps every label readable

async function loadHotspots() {
  const run = ++hotRun,
    isWanted = watchChoice();
  await loadStats($('h-days').value, $('tree'));
  if (isWanted() && app.tree?.head !== state.head) {
    const tree = { head: state.head, files: await app.repo.tree(state.head) };
    if (isWanted()) app.tree = tree;
  }
  if (run === hotRun) renderHotspots(true);
}
const shownFile = path => (!zoom || path.startsWith(`${zoom}/`)) && !($('h-noise').checked && NOISE.test(path));
function childrenOf(prefix, area, totals) {
  const start = prefix ? prefix.length + 1 : 0,
    nodes = new Map();
  for (const [size, path] of app.tree.files) {
    if ((prefix && !path.startsWith(`${prefix}/`)) || !shownFile(path)) continue;
    const slash = path.indexOf('/', start),
      key = slash < 0 ? path : path.slice(0, slash),
      node = nodes.get(key) || { path: key, folder: slash >= 0, value: 0, size: 0 };
    node.size += size;
    node.value += area === 'churn' ? totals.get(path)?.churn || 0 : size;
    nodes.set(key, node);
  }
  return [...nodes.values()];
}
const itemHue = ({ path, folder }) => (folder ? folderHue(path) : fileHue(path));
function renderHotspots(fresh = false) {
  if (!app.stats || !app.tree) return;
  const box = $('tree'),
    totals = pathTotals(),
    area = $('h-area').value,
    parts = zoom ? zoom.split('/') : [],
    commitsOf = path => totals.get(path)?.commits || 0;
  $('crumb').innerHTML = [
    `<button data-zoom="">${esc(app.repo.name)}</button>`,
    ...parts.map(
      (part, i) => `<span>/</span><button data-zoom="${esc(parts.slice(0, i + 1).join('/'))}">${esc(part)}</button>`,
    ),
  ].join('');
  const boxes = treemap(
    childrenOf(zoom, area, totals),
    item => childrenOf(item.path, area, totals),
    box.clientWidth,
    box.clientHeight,
  );
  const nested = boxes.filter(c => c.children.length),
    cells = [...boxes.filter(c => !nested.includes(c)), ...nested.flatMap(c => c.children)].filter(
      c => c.w > 1 && c.h > 1,
    );
  const max = Math.max(1, ...cells.map(c => commitsOf(c.item.path)));
  box.classList.toggle('fresh', fresh);
  box.innerHTML =
    nested
      .map(
        c =>
          `<button class="ring" tabindex="-1" data-zoom="${esc(c.item.path)}" aria-label="${esc(c.item.path)}" style="${place(c)};${itemHue(c.item)}"></button>`,
      )
      .join('') +
      cells
        .map(c => {
          const { path, folder, size } = c.item,
            n = commitsOf(path),
            heat = Math.round(Math.sqrt(n / max) * (HEAT.length - 1));
          const tip = `${path}\n${plural(n, 'commit')}, ${num(totals.get(path)?.churn || 0)} lines changed\n${size > 1e6 ? `${(size / 1e6).toFixed(1)} MB` : `${num(Math.ceil(size / 1000))} kB`}. ${folder ? 'Click to look inside.' : 'Click for its history.'}`;
          return `<button class="x ${heat > 2 ? 'hot' : ''}" ${folder ? 'data-zoom' : 'data-file'}="${esc(path)}" data-tip="${esc(tip)}" aria-label="${esc(`${path}, ${plural(n, 'commit')}`)}" style="${place(c)};${itemHue(c.item)};--heat:${HEAT[heat]}%">${c.w > 54 && c.h > 28 ? `<span>${esc(baseName(path))}</span>` : ''}</button>`;
        })
        .join('') +
      nested
        .map(
          c =>
            `<button class="g" data-zoom="${esc(c.item.path)}" style="left:${(c.x - c.w / 2).toFixed(1)}px;top:${(c.y - c.h / 2).toFixed(1)}px;max-width:${c.w.toFixed(1)}px">${esc(baseName(c.item.path))}</button>`,
        )
        .join('') || '<p class="empty">Nothing changed here in this period.</p>';
  const top = app.tree.files
      .filter(([, path]) => shownFile(path) && commitsOf(path))
      .sort((a, b) => commitsOf(b[1]) - commitsOf(a[1]))
      .slice(0, 20),
    most = top.length ? commitsOf(top[0][1]) : 1;
  $('hot-list').innerHTML =
    top
      .map(
        ([, path]) =>
          `<button class="item" data-file="${esc(path)}" title="${esc(path)}"><b>${esc(baseName(path))}</b><small>${plural(commitsOf(path), 'commit')} in ${esc(dirName(path) || 'the top level')}</small><div class="meter" style="${fileHue(path)};width:${(commitsOf(path) / most) * 100}%"></div></button>`,
      )
      .join('') || '<p class="empty">No commits in this period.</p>';
}

/* ---------- activity ---------- */
const topFolder = path => (path.includes('/') ? path.slice(0, path.indexOf('/')) : 'Top level');
function mondayOf(time) {
  const date = new Date(time * 1000);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7));
}
async function loadActivity() {
  const run = ++actRun;
  await loadStats($('a-days').value, $('a-title'));
  if (run === actRun) renderActivity();
}
function weeklySeries() {
  const weeks = [],
    index = new Map(),
    folders = new Map(),
    people = new Map(),
    now = new Date();
  for (
    let day = mondayOf(Date.now() / 1000 - app.stats.days * 86400);
    day <= now;
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 7)
  ) {
    index.set(+day, weeks.length);
    weeks.push(day);
  }
  const bump = (map, name, week, commit, add, del) => {
    if (!map.has(name)) map.set(name, { commits: 0, add: 0, del: 0, weeks: weeks.map(() => [0, 0, 0]) });
    const total = map.get(name),
      slot = total.weeks[week];
    total.commits += commit;
    total.add += add;
    total.del += del;
    slot[0] += commit;
    slot[1] += add;
    slot[2] += del;
  };
  for (const commit of app.stats.list) {
    const week = index.get(+mondayOf(commit.time)),
      own = new Map();
    if (week === undefined) continue;
    for (const [add, del, path] of commit.files)
      if (!NOISE.test(path)) {
        const sum = own.get(topFolder(path)) || [0, 0];
        own.set(topFolder(path), [sum[0] + add, sum[1] + del]);
      }
    const main =
      [...own].sort((a, b) => b[1][0] + b[1][1] - a[1][0] - a[1][1])[0]?.[0] || topFolder(commit.files[0]?.[2] || '');
    if (!own.has(main)) own.set(main, [0, 0]);
    for (const [name, [add, del]] of own) {
      bump(folders, name, week, +(name === main), add, del);
      bump(people, commit.author, week, +(name === main), add, del);
    }
  }
  return { weeks, folders, people };
}
// Every folder's weeks stacked around one middle line, the busiest folder at its heart.
function drawStream(weeks, ranked, lines, day) {
  const svg = $('a-stream'),
    width = svg.clientWidth,
    height = svg.clientHeight,
    value = week => (lines ? week[1] + week[2] : week[0]),
    LAYERS = 8;
  const layers = ranked
      .slice(0, LAYERS)
      .map(([name, total]) => ({ name, hue: hueOf('top', name), values: total.weeks.map(value) })),
    rest = ranked.slice(LAYERS);
  if (rest.length)
    layers.push({
      name: plural(rest.length, 'other folder'),
      other: true,
      hue: '--c:var(--fig-soft)',
      values: weeks.map((_, i) => rest.reduce((sum, [, total]) => sum + value(total.weeks[i]), 0)),
    });
  const order = [];
  layers.forEach((layer, i) => (i % 2 ? order.push(layer) : order.unshift(layer)));
  const totals = weeks.map((_, i) => layers.reduce((sum, layer) => sum + layer.values[i], 0)),
    scale = (height - 34) / Math.max(1, ...totals),
    x = i => (weeks.length > 1 ? (i / (weeks.length - 1)) * width : width / 2);
  const edge = totals.map(total => (height - 26) / 2 - (total * scale) / 2),
    unit = lines ? 'changed lines' : 'commits';
  const shapes = order.map(layer => {
    const over = weeks.map((_, i) => [x(i), edge[i]]);
    layer.values.forEach((v, i) => {
      edge[i] += v * scale;
    });
    const under = weeks.map((_, i) => [x(i), edge[i]]).reverse();
    let best = -1;
    layer.values.forEach((v, i) => {
      if (x(i) > 60 && x(i) < width - 60 && (best < 0 || v > layer.values[best])) best = i;
    });
    const label =
      best >= 0 && layer.values[best] * scale > 26
        ? `<text class="name" text-anchor="middle" x="${x(best)}" y="${edge[best] - (layer.values[best] * scale) / 2 + 5}">${esc(layer.name)}</text>`
        : '';
    return [
      `<path ${layer.other ? '' : `data-dir="${esc(layer.name)}"`} style="${layer.hue}" data-tip="${esc(`${layer.name}\n${num(layer.values.reduce((a, b) => a + b, 0))} ${unit}`)}" d="M${curve(over)}L${curve(under)}Z"/>`,
      label,
    ];
  });
  const every = Math.ceil(weeks.length / Math.max(2, Math.floor(width / 110)));
  svg.innerHTML = ranked.length
    ? shapes.map(([path]) => path).join('') +
      shapes.map(([, label]) => label).join('') +
      weeks
        .map((week, i) =>
          i % every || x(i) > width - 44 ? '' : `<text class="day" x="${x(i)}" y="${height - 2}">${day(week)}</text>`,
        )
        .join('')
    : '';
}
function renderActivity() {
  if (!app.stats) return;
  const { weeks, folders, people } = weeklySeries(),
    lines = measure === 'lines',
    size = total => (lines ? total.add + total.del : total.commits);
  for (const button of $('a-what').children) button.setAttribute('aria-pressed', button.dataset.what === measure);
  $('a-note').textContent = lines
    ? 'Added lines rise, removed lines hang below. Each row has its own scale. Lock files and media are left out.'
    : 'Each commit counts once, in the folder it changes most.';
  const ranked = map => [...map].sort((a, b) => size(b[1]) - size(a[1])).slice(0, 14),
    day = date => date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const lead = ranked(folders)[0],
    all = [...folders.values()].reduce((sum, total) => sum + size(total), 0);
  $('a-title').textContent = lead
    ? `${lead[0]} leads with ${num(size(lead[1]))} of ${num(all)} ${lines ? 'changed lines' : 'commits'}`
    : 'No commits in this period';
  drawStream(
    weeks,
    [...folders].sort((a, b) => size(b[1]) - size(a[1])),
    lines,
    day,
  );
  const every = Math.ceil(weeks.length / Math.max(2, Math.floor(($('a-rows').clientWidth - 398) / 80)));
  const block = (title, map, kind) => {
    const rows = ranked(map),
      top = Math.max(1, ...rows.flatMap(([, total]) => total.weeks.map(w => w[0])));
    return (
      `<div class="wk axis"><h2>${title}</h2><div class="days">${weeks.map((w, i) => (i % every ? '' : `<span style="left:${(i / weeks.length) * 100}%">${day(w)}</span>`)).join('')}</div><div>${lines ? 'Added and removed' : 'Commits'}</div></div>` +
      rows
        .map(([name, total]) => {
          const peak = Math.max(1, ...total.weeks.map(w => Math.max(w[1], w[2])));
          const wave = (value, base, room) =>
            `M${curve([[0, base], ...total.weeks.map((w, i) => [i + 0.5, +(base - value(w) * room).toFixed(2)]), [weeks.length, base]])}Z`;
          const areas = lines
            ? `<path class="area" d="${wave(w => w[1] / peak, 50, 49)}"/><path class="under" d="${wave(w => w[2] / peak, 50, -49)}"/>`
            : `<path class="area" d="${wave(w => w[0] / top, 100, 98)}"/>`;
          const spots = total.weeks
            .map(
              ([n, add, del], i) =>
                `<rect x="${i}" y="0" width="1" height="100" fill="transparent" data-tip="${esc(`${name}, week of ${day(weeks[i])}\n${plural(n, 'commit')}, ${num(add)} added, ${num(del)} removed`)}"/>`,
            )
            .join('');
          const mark = kind === 'person' ? faceHtml(name) : '<span class="leaf"></span>';
          return `<div class="wk" style="${kind === 'person' ? personHue(name) : hueOf('top', name)}"><button data-${kind}="${esc(name)}" title="${esc(name)}">${mark}<span>${esc(name)}</span></button><svg viewBox="0 0 ${weeks.length} 100" preserveAspectRatio="none" role="img" aria-label="${esc(`${name}: ${plural(total.commits, 'commit')}`)}">${areas}${spots}</svg><div>${lines ? countHtml(total.add, total.del) : num(total.commits)}</div></div>`;
        })
        .join('')
    );
  };
  $('a-rows').innerHTML = block('Folders', folders, 'dir') + block('People', people, 'person');
}

/* ---------- events ---------- */
for (const id of ['crumb', 'tree'])
  onPick(id, 'zoom', path => {
    zoom = path;
    $('tip').hidden = true;
    renderHotspots(true);
  });
const showHistoryOf = filters => {
  for (const id of ['g-text', 'g-author', 'g-path']) $(id).value = filters[id] || '';
  $('tip').hidden = true;
  go('graph');
};
for (const id of ['tree', 'hot-list']) onPick(id, 'file', path => showHistoryOf({ 'g-path': path }));
onPick('a-rows', 'person', name => showHistoryOf({ 'g-author': name }));
for (const id of ['a-rows', 'a-stream'])
  onPick(id, 'dir', name => {
    zoom = name === 'Top level' ? '' : name;
    $('tip').hidden = true;
    go('hotspots');
  });
onPick('a-what', 'what', what => {
  measure = what;
  renderActivity();
});
for (const select of document.querySelectorAll('.tools .days'))
  select.onchange = () => {
    for (const other of document.querySelectorAll('.tools .days')) other.value = select.value;
    busy(VIEWS[state.view]);
  };
for (const id of ['h-area', 'h-noise']) $(id).onchange = () => renderHotspots(true);
const chartSize = new ResizeObserver(() => {
  if (state.view === 'hotspots') renderHotspots();
  if (state.view === 'activity') renderActivity();
});
chartSize.observe($('tree'));
chartSize.observe($('a-title'));
