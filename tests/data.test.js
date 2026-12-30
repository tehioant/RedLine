const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path');
const { lines, repository, settled, startApp, textOf } = require('./helpers.js');

let redline;
before(async () => {
  redline = await startApp();
});
after(() => redline.stop());

async function read(page, file) {
  await page.evaluate(file => jumpTo(file), file);
  await page.waitForFunction(file => entries.get(file).hunks, file);
  return (await textOf(page, file))
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

test('a file that becomes a link shows its old text and the link, and nothing else', async () => {
  const repo = repository('link');
  repo.write('a', 'one\ntwo\n');
  repo.write('b', 'b\n');
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  fs.rmSync(path.join(repo.root, 'a'));
  fs.symlinkSync('b', path.join(repo.root, 'a'));
  repo.commit('link');
  const page = await redline.open(repo.root, { head: 'work' });
  assert.deepEqual(await read(page, 'a'), ['1\t\tone', '2\t\ttwo', '1\tb', 'No line break at the end of the file']);
});

test('a file and a folder that replace each other are shown apart', async () => {
  const repo = repository('folder');
  repo.write('thing', 'file\n');
  repo.write('other/inner', 'inside\n');
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  fs.rmSync(path.join(repo.root, 'thing'));
  fs.rmSync(path.join(repo.root, 'other'), { recursive: true });
  repo.write('thing/inner', 'new inside\nsecond\n');
  repo.write('other', 'new file\nsecond\n');
  repo.commit('swap');
  const page = await redline.open(repo.root, { head: 'work' });
  assert.deepEqual(await read(page, 'thing'), ['1\t\tfile']);
  assert.deepEqual(await read(page, 'thing/inner'), ['1\tnew inside', '2\tsecond']);
  assert.deepEqual(await read(page, 'other'), ['1\tnew file', '2\tsecond']);
  assert.deepEqual(await read(page, 'other/inner'), ['1\t\tinside']);
});

test('a renamed file still shows its changes', async () => {
  const repo = repository('rename');
  repo.write('old', lines(20));
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  repo.git('mv', 'old', 'new');
  repo.write('new', lines(20).replace('line 1\n', 'edited\n'));
  repo.commit('rename');
  const page = await redline.open(repo.root, { head: 'work' }),
    text = await read(page, 'new');
  assert.ok(text.includes('1\t\tline 1') && text.includes('1\tedited'), text.join('|'));
});

test('personal git settings do not change what is shown', async () => {
  const repo = repository('settings');
  repo.write('a', 'one\n\ntwo\n\nthree\n');
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  repo.write('a', 'one\n\ntwo\n\nTHREE\n');
  repo.commit('edit');
  repo.git('config', 'color.diff', 'always');
  repo.git('config', 'diff.suppressBlankEmpty', 'true');
  const page = await redline.open(repo.root, { head: 'work' });
  assert.deepEqual(
    (await read(page, 'a')).filter(line => /three/i.test(line)),
    ['5\t\tthree', '5\tTHREE'],
  );
});

test('Hotspots never shows the history of the repository that was open before', async () => {
  const first = repository('slow'),
    second = repository('quick');
  first.write('only-in-first', '1\n');
  first.commit('first');
  second.write('only-in-second', '1\n');
  second.commit('first');
  const page = await redline.open(first.root, { head: 'main', advanced: true });
  await page.evaluate(async root => {
    const { repo } = app,
      { stats } = repo;
    repo.stats = async (...args) => {
      const list = await stats(...args);
      await new Promise(resolve => {
        window.finish = resolve;
      });
      return list;
    };
    window.reading = go('hotspots');
    while (!window.finish) await new Promise(resolve => setTimeout(resolve, 20));
    showView('changes');
    await openRepository(gitRepository(app.desktop, root));
    window.finish();
    await window.reading;
    await go('hotspots');
  }, second.root);
  assert.deepEqual(await page.evaluate(() => [...pathTotals().keys()]), ['only-in-second']);
  assert.match(await page.locator('#hot-list').innerText(), /only-in-second/);
});

test('the commits list gets new commits while one commit is open', async () => {
  const repo = repository('commits');
  repo.write('a', '1\n');
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  repo.write('a', '2\n');
  repo.commit('second');
  const page = await redline.open(repo.root, { head: 'work', advanced: true });
  await page.evaluate(() => reviewCommit(app.range.commits[0].hash));
  repo.write('a', '3\n');
  repo.commit('third');
  await page.evaluate(async () => {
    await refresh();
    state.list = 'commits';
    renderList();
  });
  await settled(page);
  assert.match(await page.locator('#list-commits').innerText(), /third[\s\S]*second/);
  assert.equal(await page.locator('#flow h1').innerText(), 'second');
});

test('an added file shows its text when it resembles a file that was renamed', async () => {
  const repo = repository('lookalike');
  repo.write('lib/index', lines(30));
  repo.commit('first');
  repo.git('checkout', '-qb', 'work');
  repo.git('mv', 'lib/index', 'moved');
  fs.rmSync(path.join(repo.root, 'lib'), { recursive: true, force: true });
  repo.write('lib', lines(30).replace('line 3\n', 'edited\n'));
  repo.commit('move');
  const page = await redline.open(repo.root, { head: 'work' });
  assert.equal((await read(page, 'lib')).length, 30);
});

test('a new file is noticed when git status is set to leave such files out', async () => {
  const repo = repository('hidden-new');
  repo.write('a', '1\n');
  repo.commit('first');
  repo.git('config', 'status.showUntrackedFiles', 'no');
  repo.write('new', '1\n');
  const page = await redline.open(repo.root);
  assert.equal(await page.evaluate(async () => (await app.repo.open()).dirty), true);
});
