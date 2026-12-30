const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path');
const { env, home, isRunning, repository, script, slowRepository, until } = require('./helpers.js');
Object.assign(process.env, env);
const commands = require('../commands.js');
const { Refusal, openCommand, openFile, withoutFilters } = commands;
const { FETCH } = require('../app/options.js');

// All that a command gives.
async function read(command) {
  const parts = [];
  for await (const part of command) parts.push(part);
  return parts;
}

test('text that cannot be an argument or a path is refused', async () => {
  for (const text of ['\ud800', 'a\0b', 7, null, undefined]) {
    await assert.rejects(openFile({ path: text }), Refusal);
    await assert.rejects(read(commands.git({ root: text, args: ['status'] })), Refusal);
    await assert.rejects(read(commands.git({ root: home, args: ['log', text] })), Refusal);
  }
});

test('only listed git and gh commands run', async () => {
  const { root } = repository('commands');
  for (const args of [
    ['push'],
    ['diff', '--output=x'],
    ['diff', '--ext-diff'],
    ['log', '--textconv'],
    ['hash-object', '-w', '--', 'x'],
    ['hash-object', '--stdin'],
    ['fetch', 'origin'],
    ['fetch', '--no-recurse-submodules', '--no-tags', 'origin', 'refs/pull/1/head', '+refs/heads/a:refs/heads/a'],
    ['config', '-l'],
    [],
    'status',
  ])
    await assert.rejects(read(commands.git({ root, args })), Refusal, String(args));
  await assert.rejects(read(commands.gh({ args: ['pr', 'merge', '1'] })), Refusal);
  assert.deepEqual((await read(commands.git({ root, args: ['status'] }))).at(-1), ['code', 0]);
});

test('git stops when it is cancelled', async () => {
  const { root, started } = slowRepository('cancelled'),
    left = new AbortController(),
    reading = read(commands.git({ root, args: FETCH }, left.signal));
  const number = await started();
  assert.ok(isRunning(number));
  left.abort();
  await assert.rejects(reading);
  await until(() => !isRunning(number));
});

test('a file opens only from a repository that was read', async () => {
  const { root, write } = repository('opening'),
    refused = { message: /not in the open repository/ };
  write('a.txt', 'a');
  await assert.rejects(openFile({ path: path.join(root, 'a.txt') }), refused);
  await read(commands.git({ root, args: ['status'] }));
  fs.symlinkSync(__filename, path.join(root, 'link'));
  await assert.rejects(openFile({ path: path.join(root, 'link') }), refused);
  await openFile({ path: path.join(root, 'a.txt') }).catch(error =>
    assert.doesNotMatch(error.message, refused.message),
  ); // there may be no program to open it here
});

test('programs set by the repository do not run', async () => {
  const { root, git, write } = repository('filters'),
    ran = path.join(home, 'ran'),
    program = script('clean', `touch "${ran}"; cat`);
  for (const name of ['evil', 'odd=na.me']) {
    git('config', `filter.${name}.clean`, program);
    git('config', `filter.${name}.required`, 'true');
  }
  write('.gitattributes', '*.txt filter=evil\n');
  write('a.txt', 'a\n');
  await read(commands.git({ root, args: ['hash-object', '--', 'a.txt'] }));
  assert.ok(!fs.existsSync(ran));
  git('hash-object', '--', 'a.txt');
  assert.ok(fs.existsSync(ran), 'without the protection the program does run');
  assert.ok(Object.values(await withoutFilters(root)).includes('filter.odd=na.me.clean'));
  fs.appendFileSync(path.join(root, '.git/config'), Buffer.from('[filter "\xff"]\n\tclean = evil\n', 'latin1'));
  await assert.rejects(withoutFilters(root), /not valid text/);
});

test('Git LFS and personal filters stay', async () => {
  const { root, git } = repository('lfs');
  assert.deepEqual(await withoutFilters(root), {});
  git('config', 'filter.lfs.clean', 'git-lfs clean -- %f');
  git('config', 'filter.lfs.process', 'git-lfs filter-process');
  git('config', '--global', 'filter.mine.clean', 'cat');
  assert.deepEqual(await withoutFilters(root), {});
  git('config', 'lfs.extension.odd.clean', 'evil');
  assert.ok(Object.values(await withoutFilters(root)).includes('filter.lfs.clean'));
  git('config', '--remove-section', 'lfs.extension.odd');
  assert.deepEqual(await withoutFilters(root), {});
  git('config', 'filter.lfs.process', 'git-lfs filter-process; evil');
  assert.ok(Object.values(await withoutFilters(root)).includes('filter.lfs.process'));
});

test('nothing that is opened can run', () => {
  const file = (name, data) => {
    fs.writeFileSync(path.join(home, name), data);
    return path.join(home, name);
  };
  const on = (name, options) => openCommand(name, { mac: true, ...options });
  for (const name of ['a.py', 'a.command', 'a.html', 'a.ts', 'Makefile'])
    assert.deepEqual(on(file(name, 'text')), ['open', '-t', path.join(home, name)]);
  const image = file('a.PNG', '\0'),
    program = file('a.jar', '\0');
  assert.deepEqual(on(image), ['open', image]);
  assert.deepEqual(on(program), ['open', '-R', program]);
  assert.deepEqual(on(home), ['open', '-R', home]);
  assert.deepEqual(on(image, { reveal: true }), ['open', '-R', image]);
});
