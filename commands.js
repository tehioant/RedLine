// What RedLine does on this computer for the page: git, gh, the folder picker and opening files. Knows nothing about the web server.
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { GIT_OPTIONS, FETCH, FETCH_TARGETS } = require('./app/options.js');

const MAC = process.platform === 'darwin';
// Everything the page may ask of git. All of it only reads, except the two forms of fetch.
const READS = 'rev-parse symbolic-ref status diff log for-each-ref rev-list ls-tree ls-files merge-base'.split(' ');
const EXACT = [FETCH, FETCH_TARGETS, ['remote', '-v'], ['worktree', 'list', '--porcelain']].map(args =>
  args.join('\0'),
);
// One pull request, and the branch it goes into as its remote-tracking branch.
const FETCH_PULL =
  /^fetch\n--no-recurse-submodules\n--no-tags\n(?<remote>[A-Za-z0-9_][A-Za-z0-9_./-]*)\nrefs\/pull\/[0-9]+\/head\n\+refs\/heads\/(?<base>[^\s:*?[\\^~]+):refs\/remotes\/\k<remote>\/\k<base>$/;
// The only thing the page may ask of gh, GitHub's command line tool: the open pull requests of one repository.
const GH_PULLS =
  /^pr\nlist\n-R\n[a-z0-9][a-z0-9.-]*\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\n--state\nopen\n--limit\n[0-9]+\n--json\n[A-Za-z,]+$/;
const LONGEST = 200_000; // ms that a command may run
const PATIENCE = 3000; // ms that a command gets to end by itself
const PICK = ['-e', 'tell me to activate', '-e', 'POSIX path of (choose folder with prompt "Choose a git repository")'];
// These open in their usual app. Text opens in the text editor, so that no script runs, and Finder shows the rest.
const VIEWED = '.png .jpg .jpeg .gif .webp .heic .bmp .tif .tiff .ico .pdf'.split(' ');
// The settings of a repository can name programs that git runs on the content of files. These are the ones of Git LFS.
const READS_CONTENT = ['status', 'diff', 'hash-object'];
const LFS = [
  'git-lfs clean -- %f',
  'git-lfs smudge -- %f',
  'git-lfs smudge --skip -- %f',
  'git-lfs filter-process',
  'git-lfs filter-process --skip',
];
const running = new Set(); // functions that stop a running command
const roots = new Set(); // repositories read since the start: only their files can be opened

// A request that cannot be done. The page shows the message.
class Refusal extends Error {}

const realPath = file => {
  try {
    return fs.realpathSync(file);
  } catch {
    return null; // there is no such file
  }
};

/* ---------- commands ---------- */
// Text that can be an argument or a path as it is.
const isPlain = text => typeof text === 'string' && !text.includes('\0') && text.isWellFormed();

function isAllowed(args) {
  if (!Array.isArray(args) || !args.length || !args.every(isPlain)) return false;
  if (EXACT.includes(args.join('\0')) || FETCH_PULL.test(args.join('\n'))) return true;
  if (args[0] === 'hash-object') return args[1] === '--'; // only for files on disk: its options could store them
  const end = args.indexOf('--'),
    options = args.slice(1, end < 0 ? undefined : end);
  // git accepts shortened long options, so refuse the prefixes of --output, --ext-diff and --textconv too.
  return READS.includes(args[0]) && !options.some(option => /^--(ou|ext|te|show-si)/.test(option));
}

// Runs a short command to its end.
function finish(program, args, { input = '', ...options } = {}) {
  return new Promise(resolve => {
    const child = execFile(program, args, { maxBuffer: Infinity, ...options }, (error, stdout, stderr) =>
      resolve({ stdout, stderr: stderr || (error?.syscall ? error.message : ''), code: error ? 1 : 0 }),
    );
    child.stdin.on('error', () => {}); // it ended without reading
    child.stdin.end(input);
  });
}

// The environment that turns off the content filters which the repository itself sets. Those of the person's own settings stay.
async function withoutFilters(root) {
  const pattern = '^(filter\\..*\\.(clean|smudge|process)|lfs\\.extension\\..*)$';
  const args = [...GIT_OPTIONS, '-C', root, 'config', '--show-scope', '-z', '--get-regexp', pattern];
  const found = (await finish('git', args)).stdout.split('\0'),
    names = new Set();
  for (let i = 0; i + 1 < found.length; i += 2) {
    const [scope, setting] = [found[i], found[i + 1]];
    if (['system', 'global', 'command'].includes(scope)) continue;
    const [key] = setting.split('\n', 1),
      program = setting.slice(key.length + 1);
    if (key.startsWith('lfs.'))
      names.add('lfs'); // programs that Git LFS would run
    else if (!LFS.includes(program)) names.add(key.slice('filter.'.length, key.lastIndexOf('.')));
  }
  // Such a name cannot be passed on as it is, so its filter would stay on.
  if ([...names].some(name => name.includes('\ufffd')))
    throw new Refusal(
      'This repository sets a content filter whose name is not valid text, so RedLine does not read it.',
    );
  const settings = [...names].flatMap(name =>
    Object.entries({ clean: '', smudge: '', process: '', required: 'false' }).map(([key, value]) => [
      `filter.${name}.${key}`,
      value,
    ]),
  );
  if (!settings.length) return {};
  const first = Number(process.env.GIT_CONFIG_COUNT || 0),
    env = { GIT_CONFIG_COUNT: String(first + settings.length) };
  settings.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${first + i}`] = key;
    env[`GIT_CONFIG_VALUE_${first + i}`] = value;
  });
  return env;
}

// Runs a command and gives its output as it comes: ['out', text], then ['err', text] and ['code', number].
// Ends the command when the signal aborts or when nobody reads the output any more.
async function* run(program, args, env, signal) {
  const child = spawn(program, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
    detached: true, // a group of its own, so that the programs it starts can be stopped with it
  });
  try {
    await once(child, 'spawn');
  } catch (error) {
    throw new Refusal(error.code === 'ENOENT' ? `${program} is not installed` : error.message);
  }
  const exited = once(child, 'exit');
  const send = name => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(-child.pid, name);
    } catch {
      // it just ended
    }
  };
  const stop = async () => {
    send('SIGTERM'); // git then removes its lock files
    const timer = setTimeout(send, PATIENCE, 'SIGKILL');
    await exited;
    clearTimeout(timer);
  };
  const leave = () => {
    child.stdout.destroy();
    stop();
  };
  const timer = setTimeout(stop, LONGEST);
  running.add(stop);
  signal?.addEventListener('abort', leave);
  try {
    if (signal?.aborted) return;
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', text => (errors += text));
    const complained = once(child.stderr, 'end');
    for await (const text of child.stdout.setEncoding('utf8')) yield ['out', text];
    const [code] = await exited;
    // A program that git left running, such as a shared ssh connection, can keep this open.
    await Promise.race([complained, wait(PATIENCE, null, { ref: false })]);
    if (errors) yield ['err', errors];
    yield ['code', code ?? 1];
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', leave);
    await stop();
    running.delete(stop);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
const stopAll = () => Promise.all([...running].map(stop => stop()));

// How to open a file without ever running it.
function openCommand(file, { reveal = false, mac = MAC } = {}) {
  if (!reveal && fs.statSync(file).isFile()) {
    if (VIEWED.includes(path.extname(file).toLowerCase())) return [mac ? 'open' : 'xdg-open', file];
    if (mac && isText(file)) return ['open', '-t', file];
  }
  return mac ? ['open', '-R', file] : ['xdg-open', path.dirname(file)];
}
function isText(file) {
  const handle = fs.openSync(file),
    start = Buffer.alloc(8192);
  try {
    return !start.subarray(0, fs.readSync(handle, start)).includes(0);
  } finally {
    fs.closeSync(handle);
  }
}

/* ---------- what the page can ask for ---------- */
async function* git({ root, args }, signal) {
  if (!isPlain(root) || !isAllowed(args)) throw new Refusal('RedLine does not run this git command.');
  const folder = realPath(root);
  if (!folder || !fs.statSync(folder).isDirectory()) throw new Refusal(`${root} is not a folder on this computer.`);
  const filters = READS_CONTENT.includes(args[0]) ? await withoutFilters(root) : {};
  // No terminal: if git needs a password it fails with a message instead of waiting for one.
  const env = { GIT_TERMINAL_PROMPT: '0', ...filters };
  for await (const part of run('git', [...GIT_OPTIONS, '-C', root, ...args], env, signal)) {
    if (part[0] === 'code' && part[1] === 0) roots.add(folder);
    yield part;
  }
}

async function* gh({ args }, signal) {
  if (!Array.isArray(args) || !args.every(isPlain) || !GH_PULLS.test(args.join('\n')))
    throw new Refusal('RedLine does not run this gh command.');
  yield* run('gh', args, { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' }, signal);
}

async function pickFolder() {
  if (!MAC) throw new Refusal('The folder picker needs macOS. Type the path instead.');
  return finish('osascript', PICK);
}

async function openFile({ path: wanted, reveal }) {
  const file = isPlain(wanted) && realPath(wanted);
  if (!file || ![...roots].some(root => file.startsWith(root + path.sep)))
    throw new Refusal('This file is not in the open repository.');
  const [program, ...args] = openCommand(file, { reveal: Boolean(reveal) });
  const { code, stderr } = await finish(program, args, { timeout: 30_000 });
  if (code !== 0) throw new Refusal(stderr.trim() || 'The file could not be opened.');
}

module.exports = {
  MAC,
  Refusal,
  finish,
  gh,
  git,
  openCommand,
  openFile,
  pickFolder,
  realPath,
  stopAll,
  withoutFilters,
};
