// Gives the page the same interface as the Claude desktop capability. main.js checks and does what it asks.
const { contextBridge, ipcRenderer } = require('electron');

async function ask(name, request) {
  const { value, error } = await ipcRenderer.invoke(name, request);
  if (error) throw new Error(error);
  return value;
}

function spawn(program, args) {
  const at = args.indexOf('-C'), // main.js sets the options before -C itself
    request = program === 'gh' ? { args } : { root: args[at + 1], args: args.slice(at + 2) };
  const { port1: port, port2 } = new MessageChannel(),
    listeners = {};
  const on = kind => (event, act) => {
    listeners[kind + event] = act;
  };
  port.onmessage = ({ data: [kind, data] }) => {
    if (kind === 'code') listeners.close?.(data);
    else if (kind === 'error') listeners.error?.(new Error(data));
    else listeners[`${kind}data`]?.(data);
  };
  ipcRenderer.postMessage(program, request, [port2]);
  return { stdout: { on: on('out') }, stderr: { on: on('err') }, on: on(''), kill: async () => port.close() };
}

const desktop = {
  childProcess: { spawn, exec: () => ask('pick') }, // exec is only used for the folder picker
  shell: {
    openPath: path => ask('open', { path }),
    showItemInFolder: path => ask('open', { path, reveal: true }),
  },
  os: { homedir: async () => (await ask('info')).home, platform: async () => (await ask('info')).platform },
  app: { dock: { setIcon: async () => {} } },
  window: { setOptions: async () => ({ applied: 'never' }) },
  permissions: { state: async () => 'granted', manage: async () => {} },
};
contextBridge.exposeInMainWorld('claude', { use: async name => (name === 'desktop' ? desktop : null) });
