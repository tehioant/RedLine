const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path');
const { lines, reload, repository, settled, startApp, textOf } = require('./helpers.js');

let redline;
before(async () => {
  redline = await startApp();
});
after(() => redline.stop());

const viewed = page =>
  page.evaluate(() =>
    [...entries.values()]
      .filter(entry => entry.seen)
      .map(entry => entry.file.path)
      .sort(),
  );
const mark = (page, ...files) =>
  page.evaluate(files => {
    for (const file of files) setSeen(file, true, false);
  }, files);
const refresh = page => page.evaluate(() => refresh());
const noticed = async page => {
  await settled(page);
  return page.evaluate(async () => {
    await checkForChanges();
    return !$('stale').hidden;
  });
};

function edited(name) {
  const repo = repository(name);
  repo.write('a.txt', lines(9));
  repo.write('b.txt', lines(9));
  repo.commit('first');
  repo.write('a.txt', lines(9).replace('line 2', 'edit one'));
  repo.write('b.txt', lines(9).replace('line 2', 'edit one'));
  repo.write('new.txt', 'one\n');
  fs.symlinkSync('a.txt', path.join(repo.root, 'link'));
  repo.git('add', 'link');
  return repo;
}

test('a viewed mark clears when the file is edited, even with the same number of changed lines', async () => {
  const repo = edited('marks-edit'),
    page = await redline.open(repo.root);
  await mark(page, 'a.txt', 'b.txt', 'new.txt', 'link');
  repo.write('a.txt', lines(9).replace('line 2', 'edit two'));
  repo.write('new.txt', 'two\n');
  fs.rmSync(path.join(repo.root, 'link'));
  fs.symlinkSync('b.txt', path.join(repo.root, 'link'));
  await refresh(page);
  assert.deepEqual(await viewed(page), ['b.txt']);
});

test('viewed marks stay after a commit that leaves the files alone, and after committing them', async () => {
  const repo = edited('marks-commit'),
    page = await redline.open(repo.root);
  repo.git('branch', 'base');
  await page.evaluate(() => {
    state.base = 'base';
    return refresh();
  });
  await mark(page, 'a.txt', 'new.txt');
  repo.commit('the same content');
  await refresh(page);
  assert.deepEqual(await viewed(page), ['a.txt', 'new.txt']);
  repo.write('c.txt', 'c\n');
  repo.commit('another file');
  await refresh(page);
  assert.deepEqual(await viewed(page), ['a.txt', 'new.txt']);
});

test('the notice appears for every edit, and only for edits', async () => {
  const repo = edited('notice'),
    page = await redline.open(repo.root);
  assert.equal(await noticed(page), false);
  repo.write('a.txt', lines(9).replace('line 2', 'edit two'));
  assert.equal(await noticed(page), true, 'a changed line was rewritten');
  await refresh(page);
  assert.equal(await noticed(page), false);
  repo.write('new.txt', 'two\n');
  assert.equal(await noticed(page), true, 'a file that git does not track was edited');
});

test('a viewed file shows its text when the mark is taken off after a reload', async () => {
  const repo = edited('untick'),
    page = await redline.open(repo.root);
  await mark(page, 'a.txt', 'b.txt');
  await reload(page);
  assert.deepEqual(await viewed(page), ['a.txt', 'b.txt']);
  await page.locator('.file[data-path="a.txt"] label.see').click();
  await page.waitForFunction(() => entries.get('a.txt').hunks);
  assert.match(await textOf(page, 'a.txt'), /edit one/);
  await page.evaluate(() => $('opt-unsee').click());
  await page.waitForFunction(() => entries.get('b.txt').hunks);
  assert.match(await textOf(page, 'b.txt'), /edit one/);
});

test('a file that cannot be read does not stop the comparison', async () => {
  const repo = edited('unreadable');
  fs.symlinkSync('nowhere', path.join(repo.root, 'broken'));
  fs.mkdirSync(path.join(repo.root, 'folder'));
  fs.symlinkSync('folder', path.join(repo.root, 'folder-link'));
  const page = await redline.open(repo.root);
  assert.deepEqual(await page.evaluate(() => [...entries.keys()].sort()), [
    'a.txt',
    'b.txt',
    'broken',
    'folder-link',
    'link',
    'new.txt',
  ]);
  assert.deepEqual(page.errors, []);
});

test('Fetch updates every remote, drops deleted branches and keeps local ones', async () => {
  const origin = repository('origin'),
    other = repository('other'),
    repo = repository('clone');
  for (const remote of [origin, other]) {
    remote.write('a.txt', 'a\n');
    remote.commit('first');
    remote.git('branch', 'gone');
  }
  repo.git('remote', 'add', 'origin', origin.root);
  repo.git('remote', 'add', 'other', other.root);
  repo.git('fetch', '-q', '--all');
  repo.git('checkout', '-q', '-B', 'main', 'origin/main');
  repo.git('branch', 'gone', 'origin/gone');
  for (const remote of [origin, other]) {
    remote.git('branch', '-D', 'gone');
    remote.git('branch', 'fresh');
  }
  const page = await redline.open(repo.root, { head: 'main' });
  await page.evaluate(() => fetchRemote());
  await settled(page);
  assert.deepEqual(await page.evaluate(() => app.refs.map(ref => `${ref.kind} ${ref.name}`).sort()), [
    'local gone',
    'local main',
    'remote origin/fresh',
    'remote origin/main',
    'remote other/fresh',
    'remote other/main',
  ]);

  other.git('branch', 'never-seen');
  origin.git('branch', 'later');
  repo.git('remote', 'set-url', 'other', '/nowhere');
  await page.evaluate(() => busy(fetchRemote));
  assert.ok(
    await page.evaluate(() => app.refs.some(ref => ref.name === 'origin/later')),
    'one remote that fails does not hide the others',
  );
  assert.doesNotMatch(await page.locator('#toast').innerText(), /up to date/);
});

test('marks and the notice follow submodules, links and scripts that git does not track', async () => {
  const lib = repository('lib'),
    repo = repository('holder');
  lib.write('a', '1\n');
  lib.commit('one');
  const old = lib.git('rev-parse', 'HEAD');
  lib.write('a', '2\n');
  const next = lib.commit('two');
  lib.write('a', '3\n');
  lib.commit('three');
  repo.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'lib');
  const sub = path.join(repo.root, 'lib');
  repo.git('-C', sub, 'checkout', '-q', old);
  repo.commit('first');
  repo.git('branch', 'base');
  repo.git('-C', sub, 'checkout', '-q', next);
  repo.write('one', 'same\n');
  repo.write('two', 'same\n');
  repo.write('run.sh', '#!/bin/sh\n');
  repo.write('-', 'dash\n');
  fs.chmodSync(path.join(repo.root, 'run.sh'), 0o755);
  fs.symlinkSync('one', path.join(repo.root, 'link'));
  const page = await redline.open(repo.root, { base: 'base' });
  assert.deepEqual(await page.evaluate(() => [entries.get('-').file.add, entries.get('link').file.add]), [1, 1]);
  await mark(page, 'lib', 'link', 'run.sh', '-');
  assert.equal(await noticed(page), false);
  repo.git('-C', sub, 'checkout', '-q', 'main');
  assert.equal(await noticed(page), true, 'the submodule moved');
  await refresh(page);
  assert.deepEqual(await viewed(page), ['-', 'link', 'run.sh']);
  fs.rmSync(path.join(repo.root, 'link'));
  fs.symlinkSync('two', path.join(repo.root, 'link'));
  assert.equal(await noticed(page), true, 'the link leads to another file with the same text');
  await refresh(page);
  assert.deepEqual(await viewed(page), ['-', 'run.sh']);
  await mark(page, 'link');
  repo.commit('add them');
  await refresh(page);
  assert.deepEqual(await viewed(page), ['-', 'link', 'run.sh']);
});

test('Fetch never removes local branches or tags', async () => {
  const origin = repository('mirror-origin'),
    repo = repository('mirror');
  origin.write('a', '1\n');
  origin.commit('first');
  repo.git('remote', 'add', 'origin', origin.root);
  repo.git('fetch', '-q');
  repo.git('checkout', '-q', '-B', 'main', 'origin/main');
  repo.git('tag', 'mine');
  repo.git('config', 'fetch.pruneTags', 'true');
  const page = await redline.open(repo.root, { head: 'main' });
  await page.evaluate(() => fetchRemote());
  assert.equal(repo.git('tag'), 'mine');
  repo.git('remote', 'add', '--mirror=fetch', 'copy', origin.root);
  repo.git('branch', 'keep');
  await page.evaluate(() => busy(fetchRemote));
  assert.match(repo.git('branch'), /keep/);
  assert.match(await page.locator('#toast').innerText(), /“copy” would overwrite/);
});
