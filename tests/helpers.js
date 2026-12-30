// Starts RedLine on a free port, makes throwaway repositories and opens them in a browser.
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs'),
  net = require('node:net'),
  os = require('node:os'),
  path = require('node:path');
const { chromium } = require('playwright');

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'redline-'));
const env = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, 'config'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
  GIT_AUTHOR_NAME: 'Ann',
  GIT_AUTHOR_EMAIL: 'ann@example.com',
  GIT_COMMITTER_NAME: 'Ann',
  GIT_COMMITTER_EMAIL: 'ann@example.com',
};
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[init]\n\tdefaultBranch = main\n');
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

function repository(name) {
  const root = path.join(home, name);
  fs.mkdirSync(root);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const commit = message => {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  return { root, git, write, commit };
}
const lines = (count, word = 'line') => Array.from({ length: count }, (_, i) => `${word} ${i + 1}\n`).join('');

const freePort = () =>
  new Promise(resolve => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

async function startServer() {
  const port = await freePort(),
    address = `http://localhost:${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-browser'], {
    env: { ...env, REDLINE_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const key = await new Promise((resolve, reject) => {
    let said = '';
    child.stdout.on('data', text => {
      said += text;
      const found = /#key=([\w-]+)/.exec(said);
      if (found) resolve(found[1]);
    });
    child.once('exit', code => reject(new Error(`The server ended with code ${code}`)));
  });
  return { port, address, key, child, stop: () => child.kill() };
}

async function startApp() {
  const server = await startServer(),
    browser = await chromium.launch();
  // Opens a comparison in a page of its own. The names inside evaluate() are the globals of the app.
  async function open(root, { base = 'main', head = 'Working tree', advanced = false } = {}) {
    const context = await browser.newContext({ viewport: { width: 1360, height: 880 }, reducedMotion: 'reduce' }),
      page = await context.newPage();
    page.errors = [];
    page.on('pageerror', error => page.errors.push(String(error)));
    await page.goto(`${server.address}/#key=${server.key}`);
    await page.evaluate(
      ([last, advanced]) => {
        localStorage.setItem('last', JSON.stringify(last));
        localStorage.setItem('advanced', JSON.stringify(advanced));
      },
      [{ root, base, head }, advanced],
    );
    await reload(page);
    return page;
  }
  return {
    ...server,
    browser,
    open,
    stop: async () => {
      await browser.close();
      server.stop();
    },
  };
}
async function reload(page) {
  await page.reload();
  await settled(page);
}
const settled = page => page.waitForFunction(() => !app.repo.sample && app.range && !jobs);
const textOf = (page, file) => page.locator(`.file[data-path="${file}"] .body`).innerText();

module.exports = { env, home, lines, reload, repository, settled, startApp, startServer, textOf };
