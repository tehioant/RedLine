const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { _electron } = require('playwright');
const { FETCH } = require('../app/options.js');
const { env, home, isRunning, lines, repository, script, settled, slowRepository, until } = require('./helpers.js');

// Starts the app with settings of its own, and gives it with its window.
async function startDesktop(name, more = {}) {
  const args = [path.join(__dirname, '..'), `--user-data-dir=${path.join(home, name)}`];
  if (process.getuid() === 0) args.push('--no-sandbox'); // Chromium has no sandbox for root, as in a container
  const redline = await _electron.launch({ args, env: { ...env, ...more } }),
    page = await redline.firstWindow();
  page.setDefaultTimeout(5000);
  await page.waitForURL('redline://**');
  await page.waitForFunction(() => app.desktop && !jobs);
  return { redline, page };
}
// What a command says until it ends.
const run = (page, program, args) =>
  page.evaluate(
    async ([program, args]) => {
      const desktop = await claude.use('desktop');
      return new Promise((resolve, reject) => {
        const child = desktop.childProcess.spawn(program, args);
        let out = '',
          err = '';
        child.stdout.on('data', text => (out += text));
        child.stderr.on('data', text => (err += text));
        child.on('close', code => resolve({ out, err, code }));
        child.on('error', error => reject(error));
      });
    },
    [program, args],
  );
const beginFetch = (page, root) =>
  page.evaluate(
    async args => {
      window.child = (await claude.use('desktop')).childProcess.spawn('git', args);
    },
    ['-C', root, ...FETCH],
  );

let redline, page;
before(async () => {
  ({ redline, page } = await startDesktop('desktop'));
});
after(() => redline.close());

test('the app reads a repository and opens it again the next time', async () => {
  const { root, write, commit } = repository('desktop-repo');
  write('a.txt', lines(9));
  commit('first');
  write('a.txt', lines(9).replace('line 2', 'edited'));
  await page.evaluate(root => openFolder(root, { root, base: 'main', head: 'Working tree' }), root);
  await settled(page);
  await page.locator('.file[data-path="a.txt"] .body', { hasText: 'edited' }).waitFor();
  await redline.close();
  ({ redline, page } = await startDesktop('desktop'));
  await settled(page);
  assert.equal(await page.evaluate(() => app.repo.root), root);
});

test('output arrives whole, with errors and the exit code', async () => {
  const { root, write, commit } = repository('desktop-output'),
    text = 'é€😀'.repeat(200000);
  write('é.txt', text);
  commit('One');
  const shown = await run(page, 'git', ['-C', root, 'log', '-p']);
  assert.ok(shown.out.includes(text));
  assert.equal(shown.code, 0);
  const failed = await run(page, 'git', ['-C', root, 'rev-parse', '--verify', 'nothing']);
  assert.notEqual(failed.code, 0);
  assert.match(failed.err, /fatal/);
});

test('the page can only ask for what RedLine needs', async () => {
  await assert.rejects(run(page, 'git', ['-C', home, 'push']), /RedLine does not run this git command/);
  await assert.rejects(run(page, 'gh', ['pr', 'merge', '1']), /RedLine does not run this gh command/);
  const opening = page.evaluate(async file => (await claude.use('desktop')).shell.openPath(file), __filename);
  await assert.rejects(opening, /Error: This file is not in the open repository/);
  assert.equal(await page.evaluate(() => typeof require + typeof process), 'undefinedundefined');
});

test('a path can be copied', async () => {
  const before = await redline.evaluate(({ clipboard }) => clipboard.readText());
  await page.evaluate(() => navigator.clipboard.writeText('a/b.txt'));
  assert.equal(await redline.evaluate(({ clipboard }) => clipboard.readText()), 'a/b.txt');
  await redline.evaluate(({ clipboard }, text) => clipboard.writeText(text), before);
});

test('the menu opens a repository chosen in the folder picker', async () => {
  const { root, commit } = repository('desktop-picked');
  commit('first');
  const choose = filePaths =>
    redline.evaluate(({ dialog }, filePaths) => {
      dialog.showOpenDialog = async () => ({ filePaths });
    }, filePaths);
  await redline.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()
      .items.find(({ label }) => label === 'File')
      .submenu.items[0].click(),
  );
  await page.locator('#opener[open]').waitFor();
  await page.evaluate(() => ($('browse').hidden = false)); // the page only offers it on macOS
  await choose([]);
  await page.click('#browse');
  await page.waitForFunction(() => $('browse').textContent === 'Choose folder');
  assert.ok(await page.locator('#opener[open]').isVisible());
  assert.equal(await page.locator('#toast').innerText(), '');
  await choose([root]);
  await page.click('#browse');
  await page.waitForFunction(root => app.repo.root === root, root);
});

test('the window keeps its size', async () => {
  const size = ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize();
  let other = await startDesktop('desktop-size');
  await other.redline.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 700));
  await wait(1000); // Electron takes note of the size after a moment
  await other.redline.close();
  other = await startDesktop('desktop-size');
  assert.deepEqual(await other.redline.evaluate(size), [900, 700]);
  await other.redline.close();
});

test('git stops when it is cancelled, and when the page leaves', async () => {
  for (const [name, leave] of [
    ['cancel', () => page.evaluate(() => window.child.kill())],
    ['leave', () => page.reload()],
  ]) {
    const { root, started } = slowRepository(`desktop-${name}`);
    await beginFetch(page, root);
    const number = await started();
    assert.ok(isRunning(number));
    await leave();
    await until(() => !isRunning(number));
  }
});

test('programs are found where the terminal finds them', async () => {
  const shell = script('shell', `echo Welcome; PATH="${home}/tools:$PATH"; eval "$2"`);
  fs.mkdirSync(path.join(home, 'tools'));
  script('tools/gh', 'echo "[]"');
  const other = await startDesktop('desktop-path', { SHELL: shell });
  const pulls = ['pr', 'list', '-R', 'github.com/a/b', '--state', 'open', '--limit', '1', '--json', 'url'];
  assert.deepEqual(await run(other.page, 'gh', pulls), { out: '[]\n', err: '', code: 0 });
  await other.redline.close();
});

test('git stops when the app quits', async () => {
  const other = await startDesktop('desktop-quit'),
    { root, started } = slowRepository('desktop-quit-repo');
  await beginFetch(other.page, root);
  const number = await started();
  await other.redline.close();
  assert.ok(!isRunning(number));
});

// Last, because Playwright keeps waiting for the page that is refused here.
test('the page stays in the app and only reads its own files', async () => {
  const address = page.url();
  await page.evaluate(() => {
    location.href = 'https://example.com/';
  });
  const status = file =>
    page.evaluate(
      file =>
        fetch(file).then(
          ({ status }) => status,
          () => 'refused',
        ),
      file,
    );
  assert.equal(await status('https://example.com/'), 'refused');
  assert.equal(await status('/app.js'), 'refused'); // the page has no need to fetch
  const statuses = await redline.evaluate(async ({ net }) => {
    const answers = ['app/app.js', 'app/..%2fmain.js', 'app/%2e%2e%2fmain.js', 'other/app.js'].map(file =>
      net.fetch(`redline://${file}`),
    );
    return (await Promise.all(answers)).map(({ status }) => status);
  });
  assert.deepEqual(statuses, [200, 404, 404, 404]);
  assert.equal(page.url(), address);
});
