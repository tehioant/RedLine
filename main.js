// RedLine: a window with the page, and the programs that it may ask for. Nothing listens on the network.
const { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const commands = require('./commands.js');

const APP = path.join(__dirname, 'app');
const ORIGIN = 'redline://app'; // an address of its own, because pages opened as files may read other files
const POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";

protocol.registerSchemesAsPrivileged([{ scheme: 'redline', privileges: { standard: true, secure: true } }]);

async function serve(request) {
  const file = path.join(APP, decodeURIComponent(new URL(request.url).pathname));
  if (!request.url.startsWith(`${ORIGIN}/`) || !file.startsWith(APP + path.sep))
    return new Response('', { status: 404 });
  const { body, headers } = await net.fetch(pathToFileURL(file).href);
  return new Response(body, {
    headers: { 'Content-Type': headers.get('Content-Type'), 'Content-Security-Policy': POLICY },
  });
}

/* ---------- what the page can ask for ---------- */
// An app opened from the Dock doesn't get the search path of the terminal, which may be the only one with gh and git-lfs.
async function useTerminalPath() {
  const { SHELL } = process.env;
  if (!SHELL) return;
  const options = { timeout: 5000, killSignal: 'SIGKILL' }; // interactive shells ignore SIGTERM
  const { stdout, code } = await commands.finish(SHELL, ['-ilc', 'printf "\\n%s" "$PATH"'], options);
  const found = stdout.split('\n').at(-1); // after anything the shell says when it starts
  if (code === 0 && found) process.env.PATH = found;
}
const pathFound = useTerminalPath(); // the window doesn't wait for it

const isOurs = frame => frame?.origin === ORIGIN;

// Sends the output of a command through a port of its own as it comes. The port closes when the page leaves, and that stops the command.
async function run({ senderFrame, ports: [port] }, program, request) {
  if (!isOurs(senderFrame)) return port.close();
  const left = new AbortController();
  port.on('close', () => left.abort());
  port.start();
  try {
    await pathFound;
    for await (const part of commands[program](request, left.signal)) port.postMessage(part);
  } catch (error) {
    port.postMessage(['error', error.message]);
  }
  port.close();
}
ipcMain.on('git', (event, request) => run(event, 'git', request));
ipcMain.on('gh', (event, request) => run(event, 'gh', request));

// Electron puts its own words around an error, so the message goes back as an answer.
function answer(name, act) {
  ipcMain.handle(name, async ({ senderFrame }, request) => {
    if (!isOurs(senderFrame)) return { error: 'Forbidden' };
    try {
      return { value: await act(request) };
    } catch (error) {
      return { error: error.message };
    }
  });
}
answer('info', () => ({ home: app.getPath('home'), platform: process.platform }));
answer('pick', async () => {
  const options = { message: 'Choose a git repository', properties: ['openDirectory'] };
  return (await dialog.showOpenDialog(BrowserWindow.getAllWindows()[0], options)).filePaths[0];
});
answer('open', commands.openFile);

/* ---------- the window ---------- */
app.on('web-contents-created', (event, contents) => {
  contents.on('will-navigate', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url); // a pull request, in the browser
    return { action: 'deny' };
  });
});

function setMenu(window) {
  const open = {
    label: 'Open Repository…',
    accelerator: 'CmdOrCtrl+O',
    click: () => window.webContents.executeJavaScript('showOpener()'),
  };
  const menu = [
    { label: 'File', submenu: [open, { type: 'separator' }, { role: 'close' }] },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(commands.MAC ? [{ role: 'appMenu' }, ...menu] : menu));
}

async function start() {
  await app.whenReady();
  protocol.handle('redline', serve);
  session.defaultSession.setSpellCheckerLanguages([]); // outside macOS it would download dictionaries
  const allowed = 'clipboard-sanitized-write'; // to copy the path of a file
  session.defaultSession.setPermissionRequestHandler((contents, permission, done) => done(permission === allowed));
  session.defaultSession.setPermissionCheckHandler((contents, permission) => permission === allowed);
  if (commands.MAC && !app.isPackaged) app.dock.setIcon(path.join(__dirname, 'icon.png')); // RedLine.app has its own
  const window = new BrowserWindow({
    name: 'main', // its size and place are kept under this name
    windowStatePersistence: true,
    width: 1360,
    height: 880,
    minWidth: 720,
    minHeight: 520,
    titleBarStyle: commands.MAC ? 'hiddenInset' : 'default',
    webPreferences: { preload: path.join(__dirname, 'preload.js') }, // the page is sandboxed and has no Node.js by default
  });
  setMenu(window);
  await window.loadURL(`${ORIGIN}/index.html`);
}

app.on('will-quit', async event => {
  event.preventDefault();
  await commands.stopAll();
  app.exit(); // quit() does nothing while the app is quitting
});

start();
