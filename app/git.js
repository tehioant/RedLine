// Reads a repository by running the git command line through the desktop capability.
// Every command only reads, except fetch() and fetchPull(), which update the remote-tracking branches.
// Pull requests are read by GitHub's own command line tool, gh, with the account signed in there.
const WORKTREE = 'Working tree';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const LOG_FORMAT = '--format=%H%x1f%P%x1f%an%x1f%ct%x1f%s';

// External diff drivers, text converters and the fsmonitor hook are off, and git does not look inside submodules, so that reading a
// repository runs none of its programs. Its content filters can only be turned off per repository: commands.js does that.
// This does not cover git's own connection to a remote: fetching, and a partial clone, whose missing files git gets as it reads.
// The options before the git command are in options.js.
const MAX_FILES = 1500; // files of one comparison that are shown
const DIFF_OPTIONS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--submodule=short',
  '--ignore-submodules=dirty',
  '-M',
];

function limiter(max) {
  let running = 0;
  const waiting = [];
  const next = () => {
    if (running >= max || !waiting.length) return;
    running++;
    const { job, resolve, reject } = waiting.shift();
    job()
      .then(resolve, reject)
      .finally(() => {
        running--;
        next();
      });
  };
  return job =>
    new Promise((resolve, reject) => {
      waiting.push({ job, resolve, reject });
      next();
    });
}

function parseCommits(text) {
  return text
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [hash, parents, author, time, ...subject] = line.split('\x1f');
      return { hash, parents: parents ? parents.split(' ') : [], author, time: +time, subject: subject.join('\x1f') };
    });
}

function parseNumstat(text) {
  const tokens = text.split('\0'),
    files = [];
  for (let i = 0; i < tokens.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tokens[i]);
    if (!match) continue;
    const file = {
      add: +match[1] || 0,
      del: +match[2] || 0,
      binary: match[1] === '-',
      path: match[3],
      old: match[3],
      status: 'M',
    };
    if (!match[3]) {
      file.old = tokens[++i];
      file.path = tokens[++i];
    }
    files.push(file);
  }
  return files;
}

// What git diff --raw says of each file: its status, and an id made of the mode and content of both sides.
// Git leaves the new content out for a file that is only on disk: that one is marked unread.
const LINK = '120000',
  SUBMODULE = '160000';
const contentId = (oldMode, oldHash, newMode, newHash = '') => `${oldMode} ${oldHash} ${newMode} ${newHash}`;
function parseRaw(text) {
  const tokens = text.split('\0'),
    files = new Map();
  for (let i = 0; i + 1 < tokens.length;) {
    const [oldMode, newMode, oldHash, newHash, code] = tokens[i++].slice(1).split(' ');
    if (code[0] === 'R' || code[0] === 'C') i++;
    const known = /[^0]/.test(newHash) || !/[^0]/.test(newMode);
    files.set(tokens[i++], {
      status: code[0],
      plain: newMode !== LINK && newMode !== SUBMODULE,
      unread: !known,
      id: contentId(oldMode, oldHash, newMode, known ? newHash : ''),
    });
  }
  return files;
}

// Asking for a file that was replaced by a folder of the same name, or the reverse, also gives the files inside that folder.
// This is the header line that only the file itself has.
const OWN_HEADER = { D: 'deleted file mode ', A: 'new file mode ', R: 'rename from ' };
function parsePatch(text, status) {
  const hunks = [],
    own = OWN_HEADER[status];
  let hunk,
    oldLine,
    newLine,
    wanted = !own;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      hunk = null;
      wanted = !own;
      continue;
    } // a file that changes type has two parts
    if (!hunk && own && line.startsWith(own)) wanted = true;
    if (!wanted) continue;
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (match) {
      hunk = { newStart: +match[2], section: match[3].trim(), lines: [] };
      hunks.push(hunk);
      oldLine = +match[1];
      newLine = +match[2];
      continue;
    }
    if (!hunk || !line) continue;
    const text = line.slice(1);
    if (line[0] === '+') hunk.lines.push({ type: '+', new: newLine++, text });
    else if (line[0] === '-') hunk.lines.push({ type: '-', old: oldLine++, text });
    else if (line[0] === ' ') hunk.lines.push({ type: ' ', old: oldLine++, new: newLine++, text });
    else if (line[0] === '\\') hunk.lines.push({ type: '\\', text });
  }
  return hunks;
}

function parseStats(text) {
  return text
    .split('\x01')
    .slice(1)
    .map(block => {
      const [head, ...lines] = block.split('\n');
      const [hash, time, author] = head.split('\x1f');
      const files = lines
        .map(line => line.split('\t'))
        .filter(p => p.length === 3)
        .map(p => [+p[0] || 0, +p[1] || 0, p[2]]);
      return { hash, time: +time, author, files };
    });
}

function parseWorktrees(text) {
  return text
    .trim()
    .split(/\n\n+/)
    .filter(Boolean)
    .map(block => {
      const lines = block.split('\n'),
        value = key => lines.find(line => line === key || line.startsWith(`${key} `))?.slice(key.length + 1);
      return {
        path: value('worktree'),
        hash: value('HEAD') || '',
        branch: (value('branch') || '').replace(/^refs\/heads\//, ''),
        bare: value('bare') !== undefined,
        locked: value('locked') !== undefined,
        missing: value('prunable') !== undefined,
      };
    })
    .filter(tree => !tree.bare);
}

// Where a remote lives on GitHub, from any spelling of its address: { host, slug: 'owner/name' }.
function parseRemote(url) {
  const match =
    /^(?!file:)(?:[a-z+]+:\/\/)?(?:[^@/]*@)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::\d+(?=\/))?[:/]\/?([^\s]+?)(?:\.git)?\/?$/i.exec(
      url,
    );
  if (!match) return null;
  let host = match[1].toLowerCase();
  if (host === 'ssh.github.com' || /^github\.com[-_]/.test(host) || (!host.includes('.') && host.includes('github')))
    host = 'github.com'; // the last two are aliases from ~/.ssh/config
  return host.includes('.') ? { host, slug: match[2] } : null;
}
const NOT_GITHUB = /(^|\.)(gitlab\.com|bitbucket\.org|azure\.com|visualstudio\.com|codeberg\.org)$/;
const PULL_FIELDS =
  'number,title,author,headRefName,headRefOid,baseRefName,isCrossRepository,isDraft,reviewDecision,updatedAt,url';

function gitRepository(desktop, folder) {
  const limit = limiter(6);
  let root = folder;

  const run = (args, options) =>
    limit(() => start('git', [...GIT_OPTIONS, '-C', root, ...args], `git ${args[0]}`, options));
  const start = (program, args, title, { ok = [0], progress, timeout = 90000 } = {}) =>
    new Promise((resolve, reject) => {
      const child = desktop.childProcess.spawn(program, args);
      let out = '',
        err = '';
      const timer = setTimeout(() => {
        child.kill().catch(() => {});
        reject(new Error(`${title} took longer than ${timeout / 1000} s and was stopped`));
      }, timeout);
      const finish = code => {
        clearTimeout(timer);
        ok.includes(code)
          ? resolve(out)
          : reject(Object.assign(new Error(err.trim() || `${title} ended with code ${code}`), { code }));
      };
      child.stdout.on('data', chunk => {
        out += chunk;
        progress?.(out.length);
      });
      child.stderr.on('data', chunk => {
        err += chunk;
      });
      child.on('close', finish);
      child.on('error', error => {
        clearTimeout(timer);
        reject(error);
      });
    });

  const tryRun = async (args, fallback = '') =>
    run(args).catch(error => {
      if (error.code === undefined) throw error;
      return fallback;
    });
  const hashOf = async rev =>
    (await run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`])).trim();
  const resolve = async rev =>
    (rev !== 'HEAD' && (await hashOf(`refs/heads/${rev}`).catch(() => ''))) || // git itself would take a tag before a branch
    hashOf(rev).catch(error => {
      throw error.code === undefined ? error : new Error(`“${rev}” is not a branch, tag or commit in this repository.`);
    });
  const commitsBetween = async (from, to) =>
    parseCommits(await run(['log', '-n', '1000', LOG_FORMAT, to, `^${from}`, '--']));

  const isNested = path => path.endsWith('/'); // git lists a repository inside this one as a folder
  // The content of files on disk, as the hashes git would give them. A link, or a file that cannot be read, has none.
  async function contentOf(all) {
    const paths = all.filter(path => !isNested(path)),
      hashes = new Map();
    const read = async part => {
      const lines = (await run(['hash-object', '--', ...part])).split('\n');
      part.forEach((path, i) => hashes.set(path, lines[i]));
    };
    for (let i = 0; i < paths.length; i += 200) {
      const part = paths.slice(i, i + 200);
      await read(part).catch(() => Promise.all(part.map(path => read([path]).catch(() => {})))); // one file that cannot be read stops the others
    }
    return hashes;
  }
  // The status and id of every file that differs between two sides. Without a second side, that is the working tree.
  async function changes(sides) {
    const files = parseRaw(await run(['diff', ...DIFF_OPTIONS, '--raw', '--no-abbrev', '-z', ...sides, '--']));
    const unread = [...files].filter(([, file]) => file.unread),
      hashes = await contentOf(unread.filter(([, file]) => file.plain).map(([path]) => path));
    // hash-object would read the file a link points to, and cannot read a submodule. A patch names the content of both.
    await Promise.all(
      unread.map(async ([path, file]) => {
        file.id +=
          hashes.get(path) ??
          contentInPatch(await tryRun(['diff', ...DIFF_OPTIONS, '--full-index', ...sides, '--', path]));
      }),
    );
    return files;
  }
  const contentInPatch = text => [...text.matchAll(/^index [0-9a-f]+\.\.([0-9a-f]+)/gm)].at(-1)?.[1] ?? ''; // the last part holds the new side

  async function changedFiles(from, to) {
    const sides = to ? [from, to] : [from];
    const [numstat, known] = await Promise.all([
      run(['diff', ...DIFF_OPTIONS, '--numstat', '-z', ...sides, '--']),
      changes(sides),
    ]);
    const files = parseNumstat(numstat).map(file => {
      const { status = 'M', id = '' } = known.get(file.path) || {};
      return { ...file, status, id };
    });
    return to ? files : [...files, ...(await untrackedFiles())];
  }

  // git stash -u keeps files that were not tracked in a third parent of the stash.
  async function stashedNewFiles({ parents }) {
    if (parents.length !== 3) return [];
    const [extra] = parseCommits(await run(['log', '-n', '1', LOG_FORMAT, parents[2], '--']));
    if (!extra.subject.startsWith('untracked files on ')) return [];
    return (await changedFiles(EMPTY_TREE, extra.hash)).map(file => ({ ...file, sides: [EMPTY_TREE, extra.hash] }));
  }

  // The files that git does not track. git diff tells how they look once they are added, for the first of them:
  // that is a command for each file, so the rest is taken for plain files.
  async function untrackedFiles() {
    const paths = (await run(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    const newFile = (path, ...options) =>
      run(['diff', ...DIFF_OPTIONS, '--no-index', ...options, '--', '/dev/null', `./${path}`], { ok: [0, 1] });
    const looks = await Promise.all(
      paths.map((path, i) => (i < 300 && !isNested(path) ? newFile(path, '--raw', '--numstat', '-z') : '')),
    );
    const modes = looks.map(look => /^:0+ (\d+)/.exec(look)?.[1] ?? '100644');
    const hashes = await contentOf(paths.filter((_, i) => i < MAX_FILES && modes[i] !== LINK));
    return Promise.all(
      paths.map(async (path, i) => {
        const nested = isNested(path),
          name = nested ? path.slice(0, -1) : path;
        const hash = modes[i] === LINK ? contentInPatch(await newFile(path, '--full-index')) : hashes.get(path);
        const [counted] = parseNumstat(looks[i]);
        const id = nested ? '' : contentId('000000', '0'.repeat(40), modes[i], hash);
        return { add: 0, del: 0, binary: false, ...counted, path: name, old: name, status: '?', id, nested };
      }),
    );
  }

  return {
    sample: false,
    get root() {
      return root;
    },
    get name() {
      return root.split(/[\\/]/).filter(Boolean).pop();
    },
    resolve,

    async open() {
      root = (await run(['rev-parse', '--show-toplevel'])).trim();
      const [branch, remoteHead, status, first] = await Promise.all([
        tryRun(['symbolic-ref', '-q', '--short', 'HEAD']),
        tryRun(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']),
        run(['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=dirty']),
        tryRun(['rev-parse', '--verify', '--quiet', 'HEAD']),
      ]);
      return {
        branch: branch.trim() || 'HEAD',
        remoteHead: remoteHead.trim(),
        dirty: status.length > 0,
        unborn: !first.trim(),
      };
    },

    // Changes whenever a branch moves or, for the working tree, when the content of a file changes.
    async fingerprint(head) {
      const parts = [run(['for-each-ref', '--format=%(refname)%(objectname)']), tryRun(['rev-parse', 'HEAD'])];
      if (head === WORKTREE)
        parts.push(
          changes(['HEAD']).then(files => JSON.stringify([...files].map(([path, { id }]) => [path, id]))),
          untrackedFiles().then(files => JSON.stringify(files.map(({ path, id }) => [path, id]))),
        );
      return (await Promise.all(parts)).join('\n');
    },

    async refs() {
      const text = await run([
        'for-each-ref',
        '--sort=-creatordate',
        '--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(creatordate:unix)%1f%(authorname)',
        'refs/heads',
        'refs/remotes',
        'refs/tags',
      ]);
      return text
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const [full, object, peeled, time, author] = line.split('\x1f');
          const kind = full.startsWith('refs/heads/') ? 'local' : full.startsWith('refs/tags/') ? 'tag' : 'remote';
          return {
            name: full.replace(/^refs\/(heads|remotes|tags)\//, ''),
            kind,
            hash: peeled || object,
            time: +time,
            author,
          };
        })
        .filter(ref => !(ref.kind === 'remote' && ref.name.endsWith('/HEAD')));
    },

    // What the sidebar shows besides the refs: how local branches relate to their remote ones, worktrees and stashes.
    async lists() {
      const [branches, worktrees, stashes] = await Promise.all([
        run([
          'for-each-ref',
          '--format=%(refname)%1f%(HEAD)%1f%(upstream)%1f%(upstream:track,nobracket)',
          'refs/heads',
        ]),
        run(['worktree', 'list', '--porcelain']),
        tryRun(['log', '-g', '-n', '200', '--format=%H%x1f%ct%x1f%gs', 'refs/stash', '--']),
      ]);
      const count = (text, word) => +(new RegExp(`${word} (\\d+)`).exec(text)?.[1] || 0);
      const trees = parseWorktrees(worktrees);
      if (trees.length && !trees.some(tree => tree.path === root)) trees[0].path = root; // git names a submodule by its folder inside .git
      return {
        tracking: new Map(
          branches
            .split('\n')
            .filter(Boolean)
            .map(line => {
              const [name, head, upstream, track] = line.split('\x1f');
              return [
                name.slice(11),
                {
                  current: head === '*',
                  upstream: upstream.replace(/^refs\/(heads|remotes)\//, ''),
                  gone: track === 'gone',
                  ahead: count(track, 'ahead'),
                  behind: count(track, 'behind'),
                },
              ];
            }),
        ),
        worktrees: trees,
        stashes: stashes
          .split('\n')
          .filter(Boolean)
          .map(line => {
            const [hash, time, text] = line.split('\x1f'),
              [, branch, message] = /^(?:WIP on|On) (.+?): ([\s\S]*)$/.exec(text) || [, '', text];
            return { hash, time: +time, branch: branch === '(no branch)' ? '' : branch, message };
          }),
      };
    },

    // The open pull requests on GitHub. A failure has a reason: missing (no gh), signin or elsewhere (not a GitHub repository).
    async pulls() {
      const fail = (reason, message, host) => {
        throw Object.assign(new Error(message), { reason, host });
      };
      const remotes = new Map(
        (await run(['remote', '-v']))
          .split('\n')
          .map(line => /^(\S+)\t(.+) \(fetch\)/.exec(line))
          .filter(Boolean)
          .map(([, name, url]) => [name, url]),
      );
      const remote = ['upstream', 'origin', ...remotes.keys()].find(name => remotes.has(name)),
        place = remote && parseRemote(remotes.get(remote));
      if (!remote) fail('elsewhere', 'This repository has no remote, so it has no pull requests.');
      if (!place || NOT_GITHUB.test(place.host) || !/^[\w.-]+\/[\w.-]+$/.test(place.slug))
        fail(
          'elsewhere',
          `Pull requests can be listed for GitHub repositories only. ${remote} is ${place ? `on ${place.host}` : 'not on GitHub'}.`,
        );
      const text = await start(
        'gh',
        ['pr', 'list', '-R', `${place.host}/${place.slug}`, '--state', 'open', '--limit', '200', '--json', PULL_FIELDS],
        'gh',
        { timeout: 40000 },
      ).catch(error => {
        if (/ENOENT|not found: gh|gh is not installed/.test(error.message)) fail('missing', error.message, place.host);
        if (/gh auth login|HTTP 401|authentication/i.test(error.message)) fail('signin', error.message, place.host);
        throw error;
      });
      return JSON.parse(text).map(pull => ({
        number: pull.number,
        title: pull.title,
        author: pull.author?.name || pull.author?.login || 'unknown',
        head: pull.headRefName,
        hash: pull.headRefOid,
        base: pull.baseRefName,
        fork: pull.isCrossRepository,
        draft: pull.isDraft,
        review: pull.reviewDecision,
        time: Date.parse(pull.updatedAt) / 1000,
        url: pull.url,
        remote,
      }));
    },
    // Gets the latest commit of a pull request, and the branch it goes into. Returns that commit.
    async fetchPull({ remote, number, base }) {
      await run(
        [
          'fetch',
          '--no-recurse-submodules',
          '--no-tags',
          remote,
          `refs/pull/${number}/head`,
          `+refs/heads/${base}:refs/remotes/${remote}/${base}`,
        ],
        { timeout: 180000 },
      );
      return hashOf('FETCH_HEAD');
    },

    async compare({ base, head, commit }) {
      if (commit) {
        const [info] = parseCommits(await run(['log', '-n', '1', LOG_FORMAT, '--end-of-options', commit, '--']));
        const from = info.parents[0] || EMPTY_TREE;
        return {
          from,
          to: info.hash,
          key: info.hash,
          commits: [info],
          files: [...(await changedFiles(from, info.hash)), ...(await stashedNewFiles(info))],
          ahead: 1,
          behind: 0,
        };
      }
      const working = head === WORKTREE;
      const [baseHash, headHash] = await Promise.all([resolve(base), resolve(working ? 'HEAD' : head)]);
      const from = (await tryRun(['merge-base', baseHash, headHash])).trim() || baseHash;
      const [files, commits, counts] = await Promise.all([
        changedFiles(from, working ? null : headHash),
        commitsBetween(baseHash, headHash),
        run(['rev-list', '--left-right', '--count', `${baseHash}...${headHash}`]),
      ]);
      const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
      return {
        from,
        to: working ? null : headHash,
        key: working ? `${headHash}+` : headHash,
        commits,
        files,
        ahead,
        behind,
      };
    },

    // The commits of a comparison, newest first.
    commits: async ({ base, head }) =>
      commitsBetween(...(await Promise.all([resolve(base), resolve(head === WORKTREE ? 'HEAD' : head)]))),

    async patch(file, range, { context, ignoreSpace }) {
      const options = [...DIFF_OPTIONS, `-U${context}`, ...(ignoreSpace ? ['-w'] : [])];
      if ('AD'.includes(file.status)) options.push('--no-renames'); // it was no rename among all files, so not here either
      if (file.nested) return '';
      if (file.status === '?')
        return run(['diff', ...options, '--no-index', '--', '/dev/null', `./${file.path}`], { ok: [0, 1] });
      const sides = file.sides || (range.to ? [range.from, range.to] : [range.from]);
      return run(['diff', ...options, ...sides, '--', ...new Set([file.old, file.path])]);
    },

    async log({ scope, base, head, text, author, path, days, count }) {
      const tips =
        scope === 'all'
          ? ['--branches', '--remotes', '--tags', 'HEAD']
          : scope === 'local'
            ? ['--branches', 'HEAD']
            : await Promise.all([resolve(base), resolve(head === WORKTREE ? 'HEAD' : head)]);
      const filters = [
        text && `--grep=${text}`,
        author && `--author=${author}`,
        +days && `--since=${days}.days`,
      ].filter(Boolean);
      return parseCommits(
        await run([
          'log',
          '--date-order',
          '-n',
          String(count),
          '-i',
          '-F',
          LOG_FORMAT,
          ...(path ? ['--parents'] : []),
          ...filters,
          ...tips,
          '--',
          ...(path ? [path] : []),
        ]),
      );
    },

    firstParents: async rev =>
      (await run(['rev-list', '--first-parent', '-n', '20000', await resolve(rev), '--'])).split('\n').filter(Boolean),

    async commit(hash) {
      const [body, parent] = await Promise.all([
        run(['log', '-n', '1', '--format=%B', hash, '--']),
        tryRun(['rev-parse', '--verify', '--quiet', `${hash}^`]),
      ]);
      return { body: body.trim(), files: await changedFiles(parent.trim() || EMPTY_TREE, hash) };
    },

    async stats(days, head, progress) {
      return parseStats(
        await run(
          [
            'log',
            `--since=${days}.days`,
            '--no-merges',
            '--no-renames',
            '--no-ext-diff',
            '--no-textconv',
            '--numstat',
            '--format=%x01%H%x1f%ct%x1f%an',
            await resolve(head === WORKTREE ? 'HEAD' : head),
            '--',
          ],
          { progress, timeout: 180000 },
        ),
      );
    },

    async tree(head) {
      const text = await run(['ls-tree', '-r', '-l', '-z', await resolve(head === WORKTREE ? 'HEAD' : head)]);
      return text
        .split('\0')
        .filter(Boolean)
        .map(line => {
          const tab = line.indexOf('\t');
          return [+line.slice(0, tab).split(/\s+/)[3] || 0, line.slice(tab + 1)];
        });
    },

    // Updates the remote-tracking branches of every remote, and removes those whose branch was deleted there.
    // A mirror writes to the local branches themselves, so fetching it could remove work.
    async fetch() {
      const targets = (await tryRun(FETCH_TARGETS)).split('\n').map(line => /^remote\.(.+)\.fetch .*:(.+)$/.exec(line));
      const mirror = targets.find(target => target && !target[2].startsWith('refs/remotes/'));
      if (mirror)
        throw new Error(
          `Fetching “${mirror[1]}” would overwrite your own branches, tags or notes. Run git fetch in Terminal instead.`,
        );
      return run(FETCH, { timeout: 180000 });
    },
  };
}
