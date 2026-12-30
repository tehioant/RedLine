// Stands in for the Claude desktop capability: git, gh, the folder picker and opening files go through server.js on this computer.
(() => {
  if (window.claude) return; // the desktop app brings its own
  // server.js opens the page with its key after the #. The key stays in this browser, and other accounts on this computer do not have it.
  const takeKey = () => {
    const given = /^#key=([\w-]+)$/.exec(location.hash)?.[1];
    if (given) {
      localStorage.setItem('key', given);
      history.replaceState(null, '', location.pathname);
    }
    return given;
  };
  takeKey();
  addEventListener('hashchange', () => {
    if (takeKey()) location.reload();
  }); // the address was opened in this same tab
  const key = localStorage.getItem('key') || '';
  const post = async (path, body, signal) => {
    let response;
    try {
      response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-RedLine': key },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('RedLine is not running. Start it again, then reload this page.');
    }
    if (response.status === 403)
      throw new Error(
        'This browser is not connected to RedLine yet. Start RedLine.command again: it opens a page that is.',
      );
    if (!response.ok) throw new Error(await response.text());
    return response;
  };

  function spawn(program, args) {
    const at = args.indexOf('-C'),
      abort = new AbortController(),
      listeners = {}; // the server sets the options before -C itself
    const on = kind => (event, act) => {
      listeners[kind + event] = act;
    };
    (async () => {
      const response = await (program === 'gh'
        ? post('/api/gh', { args }, abort.signal)
        : post('/api/git', { root: args[at + 1], args: args.slice(at + 2) }, abort.signal));
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = '',
        code;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const lines = (rest + value).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          const [kind, data] = JSON.parse(line);
          if (kind === 'code') code = data;
          else listeners[`${kind}data`]?.(data);
        }
      }
      if (code === undefined) throw new Error(`RedLine stopped before ${program} finished.`);
      listeners.close?.(code);
    })().catch(error => {
      if (error.name !== 'AbortError') listeners.error?.(error);
    });
    return { stdout: { on: on('out') }, stderr: { on: on('err') }, on: on(''), kill: async () => abort.abort() };
  }

  const info = async () => (await post('/api/info', {})).json();
  const desktop = {
    childProcess: { spawn, exec: async () => (await post('/api/pick', {})).json() }, // exec is only used for the folder picker
    shell: {
      openPath: path => post('/api/open', { path }),
      showItemInFolder: path => post('/api/open', { path, reveal: true }),
    },
    os: { homedir: async () => (await info()).home, platform: async () => (await info()).platform },
    app: {
      dock: {
        setIcon: async url => {
          document.head.append(Object.assign(document.createElement('link'), { rel: 'icon', href: url }));
        },
      },
    },
    window: { setOptions: async () => ({ applied: 'never' }) },
    permissions: { state: async () => 'granted', manage: async () => {} },
  };
  window.claude = { use: async name => (name === 'desktop' && (await info()) ? desktop : null) };
})();
