const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  http = require('node:http'),
  net = require('node:net'),
  path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { env, home, repository, startServer } = require('./helpers.js');
Object.assign(process.env, env);
const { KEY, SUPPORT, loadKey } = require('../server.js');
const { openCommand, withoutFilters } = require('../commands.js');
const { FETCH } = require('../app/options.js');

let server;
before(async () => {
  server = await startServer();
});
after(() => server.stop());

const script = (name, text) => {
  const file = path.join(home, name);
  fs.writeFileSync(file, `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  return file;
};
// A repository whose fetch waits for a minute, and the number of the program that waits.
function slowRepository(name) {
  const { root, git } = repository(name),
    file = path.join(home, `${name}.pid`);
  git('remote', 'add', 'origin', 'ssh://nowhere/x');
  git('config', 'core.sshCommand', script(`${name}.ssh`, `echo $$ > "${file}"; exec sleep 60`));
  const started = async () => {
    await until(() => fs.existsSync(file) && fs.statSync(file).size);
    return Number(fs.readFileSync(file, 'utf8'));
  };
  return { root, started };
}
async function until(check) {
  for (const end = Date.now() + 5000; !check(); await wait(50)) assert.ok(Date.now() < end, 'took too long');
}
function isRunning(number) {
  try {
    process.kill(number, 0);
  } catch {
    return false;
  }
  // A stopped program that nobody collected yet still has a number. macOS has no /proc.
  if (!fs.existsSync('/proc/self')) return true;
  return !/\) Z/.test(fs.readFileSync(`/proc/${number}/stat`, 'utf8'));
}
function ask(path, { method = 'POST', body = {}, raw = JSON.stringify(body), headers = {}, port = server.port } = {}) {
  const request = http.request({
    host: '127.0.0.1',
    port,
    path,
    method,
    agent: false,
    headers: { Host: `localhost:${port}`, 'X-RedLine': KEY, ...headers },
  });
  const answer = new Promise((resolve, reject) => {
    request.on('error', reject);
    request.on('response', async response => {
      let text = '';
      try {
        for await (const chunk of response.setEncoding('utf8')) text += chunk;
        resolve({ status: response.statusCode, headers: response.headers, text });
      } catch (error) {
        reject(error);
      }
    });
  });
  request.end(method === 'POST' ? raw : undefined);
  return Object.assign(answer, { leave: () => request.destroy() });
}
const statusOf = async (...args) => (await ask(...args)).status;

test('the page holds no key and requests need it', async () => {
  const page = await ask('/', { method: 'GET' });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.ok(!page.text.includes(KEY));
  assert.equal(server.key, KEY);
  assert.equal(await statusOf('/api/info'), 200);
  assert.equal(await statusOf('/api/info', { headers: { Origin: server.address } }), 200);
  for (const headers of [
    { 'X-RedLine': 'wrong' },
    { 'X-RedLine': '' },
    { Origin: 'http://example.com' },
    { Host: 'example.com' },
  ])
    assert.equal(await statusOf('/api/info', { headers }), 403, JSON.stringify(headers));
  assert.equal(await statusOf('/', { method: 'GET', headers: { Host: 'example.com' } }), 403);
});

test('only the files of the page are served', async () => {
  for (const file of [
    '/../server.js',
    '/../../../../../etc/passwd',
    '/vendor',
    '/vendor/',
    '/nothing.js',
    '//etc/passwd',
  ])
    assert.equal(await statusOf(file, { method: 'GET' }), 404, file);
  const head = await ask('/app.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.ok(Number(head.headers['content-length']) > 0);
});

test('only this account can read the key, and it stays the same', () => {
  assert.equal(fs.statSync(path.join(SUPPORT, 'key')).mode & 0o777, 0o600);
  assert.equal(loadKey(), KEY);
});

test('malformed requests are refused', async () => {
  for (const raw of ['[]', '1', '', '{', '"text"', 'null', '['.repeat(100000)])
    assert.equal(await statusOf('/api/git', { raw }), 400, raw.slice(0, 10));
  for (const place of ['/api/nothing', '/toString', '/api/git?x']) assert.equal(await statusOf(place), 400, place);
  for (const text of ['\ud800', 'a\0b', 7, null, undefined]) {
    assert.equal(await statusOf('/api/open', { body: { path: text } }), 400);
    assert.equal(await statusOf('/api/git', { body: { root: text, args: ['status'] } }), 400);
    assert.equal(await statusOf('/api/git', { body: { root: home, args: ['log', text] } }), 400);
  }
  const socket = net.connect(server.port, '127.0.0.1');
  socket.write(`GET /a\0b HTTP/1.0\r\nHost: localhost:${server.port}\r\n\r\n`);
  assert.match(String((await once(socket, 'data'))[0]), / 400 /);
  socket.destroy();
  assert.equal(await statusOf('/api/info'), 200, 'the server still runs');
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
    assert.equal(await statusOf('/api/git', { body: { root, args } }), 400, String(args));
  assert.equal(await statusOf('/api/gh', { body: { args: ['pr', 'merge', '1'] } }), 400);
  assert.equal(await statusOf('/api/git', { body: { root, args: ['status'] } }), 200);
});

test('output arrives whole, with errors and the exit code', async () => {
  const { root, write, commit } = repository('output');
  write('é.txt', 'é€😀'.repeat(200000));
  commit('One');
  const run = async args =>
    (await ask('/api/git', { body: { root, args } })).text
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
  const parts = await run(['diff', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'HEAD']),
    text = parts
      .filter(([kind]) => kind === 'out')
      .map(([, data]) => data)
      .join('');
  assert.ok(text.includes('é€😀'.repeat(200000)));
  assert.deepEqual(parts.at(-1), ['code', 0]);
  const failed = await run(['rev-parse', '--verify', 'nothing']);
  assert.equal(failed.at(-2)[0], 'err');
  assert.notEqual(failed.at(-1)[1], 0);
});

test('git stops when the page leaves', async () => {
  const { root, started } = slowRepository('leaving'),
    request = ask('/api/git', { body: { root, args: FETCH } });
  const number = await started();
  assert.ok(isRunning(number));
  request.leave();
  await assert.rejects(request);
  await until(() => !isRunning(number));
});

test('a file opens only from a repository that was read', async () => {
  const { root, write } = repository('opening');
  write('a.txt', 'a');
  const body = { path: path.join(root, 'a.txt') };
  assert.match((await ask('/api/open', { body })).text, /not in the open repository/);
  await ask('/api/git', { body: { root, args: ['status'] } });
  assert.doesNotMatch((await ask('/api/open', { body })).text, /not in the open repository/); // there may be no program to open it here
  fs.symlinkSync(__filename, path.join(root, 'link'));
  assert.match((await ask('/api/open', { body: { path: path.join(root, 'link') } })).text, /not in the open/);
});

test('both addresses of localhost are taken', async t => {
  const probe = net.createServer();
  const free = await new Promise(resolve =>
    probe.on('error', () => resolve(false)).listen(0, '::1', () => resolve(true)),
  );
  if (!free) return t.skip('no IPv6 here');
  probe.close();
  const socket = net.connect(server.port, '::1');
  socket.write(`GET /api/ping?x HTTP/1.0\r\nHost: localhost:${server.port}\r\n\r\n`);
  assert.match(String((await once(socket, 'data'))[0]), / 200 /);
  socket.destroy();
});

// Starts RedLine again on a port, and gives what it said until it ended.
async function start(port) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-browser'], {
    env: { ...env, REDLINE_PORT: String(port) },
  });
  let said = '';
  for (const output of [child.stdout, child.stderr]) output.on('data', text => (said += text));
  const [code] = await once(child, 'close');
  return { code, said };
}

test('the key is not given to a server of someone else', async () => {
  for (const answer of ['RedLine', 'x'.repeat(1 << 20)]) {
    const other = http.createServer((request, response) => response.end(answer)).listen(0, '127.0.0.1');
    await once(other, 'listening');
    const { code, said } = await start(other.address().port);
    other.close();
    assert.equal(code, 1);
    assert.match(said, /used by another program/);
    assert.ok(!said.includes(KEY));
  }
});

test('a second start opens the first, and stopping ends its commands', async () => {
  const first = await startServer(),
    again = await start(first.port);
  assert.equal(again.code, 0);
  assert.match(again.said, /already running/);
  assert.ok(again.said.includes(KEY));
  const { root, started } = slowRepository('stopping'),
    request = ask('/api/git', { body: { root, args: FETCH }, port: first.port });
  request.catch(() => {});
  const number = await started();
  first.stop();
  await once(first.child, 'exit');
  assert.ok(!isRunning(number));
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
  await ask('/api/git', { body: { root, args: ['hash-object', '--', 'a.txt'] } });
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
