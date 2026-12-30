// RedLine: review git changes in the browser. Serves only this computer. Needs Node.js 22+ and git, and gh to list pull requests.
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const commands = require('./commands.js');

const { MAC, finish, realPath } = commands;
const PORT = Number(process.env.REDLINE_PORT || 8795);
const ADDRESS = `http://localhost:${PORT}`;
const APP = path.join(__dirname, 'app');
const SUPPORT = MAC
  ? path.join(os.homedir(), 'Library/Application Support/RedLine')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'redline');
const HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
const ORIGINS = HOSTS.map(host => `http://${host}`);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
};
const HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const MOST_BYTES = 1 << 20; // of a request

/* ---------- the key ---------- */
// The page needs the key to use this server. Only this account can read the file it is kept in.
function loadKey() {
  const file = path.join(SUPPORT, 'key'),
    key = randomBytes(32).toString('base64url');
  try {
    if (fs.existsSync(file)) {
      const { uid, mode } = fs.statSync(file);
      if (uid === process.getuid() && !(mode & 0o077)) {
        const kept = fs.readFileSync(file, 'utf8').trim();
        if (kept.length >= 32) return kept;
      }
      fs.rmSync(file);
    }
    fs.mkdirSync(SUPPORT, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, key, { flag: 'wx', mode: 0o600 });
  } catch {
    // the key is good until RedLine stops
  }
  return key;
}
const KEY = loadKey();
// Shows that this server has the key, without giving it away.
const proof = question => createHmac('sha256', KEY).update(question).digest('hex');
const isSame = (a, b) => timingSafeEqual(Buffer.from(proof(a)), Buffer.from(proof(b)));

/* ---------- requests ---------- */
function start(response, status, kind) {
  response.writeHead(status, { ...HEADERS, 'Content-Type': kind });
}
function reply(response, status, body = '', kind = 'text/plain; charset=utf-8') {
  response.setHeader('Content-Length', Buffer.byteLength(body));
  start(response, status, kind);
  response.end(body);
}

// An answer other than the expected one.
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const replyJson = (response, data) => reply(response, 200, JSON.stringify(data), 'application/json');

// Sends the output of a command to the page as it comes. A page that leaves stops the command.
async function stream(response, act, body) {
  const left = new AbortController();
  response.on('close', () => left.abort());
  for await (const part of act(body, left.signal)) {
    if (response.destroyed) return;
    if (!response.headersSent) start(response, 200, 'application/x-ndjson');
    if (!response.write(`${JSON.stringify(part)}\n`)) await once(response, 'drain', { signal: left.signal });
  }
  response.end();
}

const ACTIONS = {
  '/api/info': response => replyJson(response, { home: os.homedir(), platform: process.platform }),
  '/api/git': (response, body) => stream(response, commands.git, body),
  '/api/gh': (response, body) => stream(response, commands.gh, body),
  '/api/pick': async response => replyJson(response, await commands.pickFolder()),
  '/api/open': async (response, body) => {
    await commands.openFile(body);
    reply(response, 200);
  },
};

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MOST_BYTES) throw new HttpError(400, 'Bad request');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // answered below
  }
  throw new HttpError(400, 'Bad request');
}

function answerGet(request, response) {
  const [place, question = ''] = request.url.split(/\?(.*)/s);
  if (place === '/api/ping') return reply(response, 200, proof(question));
  const file = realPath(path.join(APP, place === '/' ? 'index.html' : place)),
    kind = file && TYPES[path.extname(file)];
  if (!kind || !file.startsWith(APP + path.sep) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Not found');
  reply(response, 200, fs.readFileSync(file), kind);
}
async function answerPost(request, response) {
  const { origin } = request.headers;
  if ((origin && !ORIGINS.includes(origin)) || !isSame(request.headers['x-redline'] || '', KEY))
    throw new HttpError(403, 'Forbidden');
  const act = Object.hasOwn(ACTIONS, request.url) && ACTIONS[request.url],
    body = await readBody(request);
  if (!act) throw new HttpError(400, 'Bad request');
  await act(response, body);
}
async function answer(request, response) {
  try {
    // The Host check stops a website from reaching this server under its own name.
    if (!HOSTS.includes(request.headers.host)) throw new HttpError(403, 'Forbidden');
    if (request.method === 'POST') await answerPost(request, response);
    else if (request.method === 'GET' || request.method === 'HEAD') answerGet(request, response);
    else throw new HttpError(501, 'RedLine does not answer this kind of request.');
  } catch (error) {
    if (response.destroyed) return; // the page left
    const status = error instanceof commands.Refusal ? 400 : error.status;
    if (!status) console.error(error);
    if (response.headersSent) response.destroy();
    else reply(response, status || 500, status ? error.message : 'RedLine ran into a problem. Its window says more.');
  }
}

/* ---------- starting and stopping ---------- */
async function listen(host) {
  // The time limits are for a request to arrive.
  const server = http.createServer({ headersTimeout: 30_000, requestTimeout: 30_000 }, answer);
  server.listen(PORT, host);
  await once(server, 'listening');
}

async function show() {
  const address = `${ADDRESS}/#key=${KEY}`;
  if (process.argv.includes('--no-browser')) console.log(`Open ${address}`);
  // Through its input, because every account can see the arguments of a running program.
  else if (MAC) await finish('osascript', ['-'], { input: `open location "${address}"` });
  else await finish('xdg-open', [address]);
}

// Whether the server on this port is a RedLine of this account. Another account must not get the key.
function isOurs() {
  const question = randomBytes(16).toString('hex'),
    expected = proof(question);
  return new Promise(resolve => {
    const options = {
      host: '127.0.0.1',
      port: PORT,
      path: `/api/ping?${question}`,
      agent: false,
      signal: AbortSignal.timeout(3000),
    };
    const request = http.get(options, response => {
      let said = '';
      response.setEncoding('utf8').on('data', text => {
        said += text;
        if (said.length > expected.length) request.destroy();
      });
      response.on('close', () => resolve(isSame(said, expected)));
    });
    request.on('error', () => resolve(false));
  });
}

async function stop() {
  await commands.stopAll();
  console.log('\nRedLine stopped.');
  process.exit();
}

async function main() {
  const taken = `Port ${PORT} is used by another program or another account. Close it, or start RedLine on another one: REDLINE_PORT=8796 node "${__filename}"`;
  try {
    await listen('127.0.0.1');
  } catch {
    if (await isOurs()) {
      console.log(`RedLine is already running at ${ADDRESS}`);
      return show();
    }
    console.error(taken);
    process.exit(1);
  }
  try {
    await listen('::1'); // localhost is also ::1, so nobody else may answer there
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      console.error(taken);
      process.exit(1);
    }
  }
  process.stdout.on('error', () => {}); // the Terminal window was closed
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(name, stop);
  console.log(`RedLine is running at ${ADDRESS}\nKeep this window open. Press Control-C to stop.`);
  await show();
}

if (require.main === module) main();

module.exports = { KEY, SUPPORT, loadKey };
