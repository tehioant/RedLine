#!/usr/bin/env python3
"""RedLine: review git changes in the browser. Serves only this computer; needs Python 3.9+ and git, and gh to list pull requests."""
import codecs, errno, hashlib, hmac, http.client, json, os, re, secrets, selectors, shutil, signal, socket, subprocess, sys, threading, urllib.request, webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get('REDLINE_PORT', '8795'))
APP = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'app')
MAC = sys.platform == 'darwin'
SUPPORT = os.path.expanduser('~/Library/Application Support/RedLine') if MAC \
    else os.path.join(os.environ.get('XDG_CONFIG_HOME') or os.path.expanduser('~/.config'), 'redline')
HOSTS = {f'localhost:{PORT}', f'127.0.0.1:{PORT}'}
TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2'}
POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

# Everything the page may ask of git. All of it only reads, except the two forms of fetch.
READS = {'rev-parse', 'symbolic-ref', 'status', 'diff', 'log', 'for-each-ref', 'rev-list', 'ls-tree', 'ls-files', 'merge-base'}
with open(os.path.join(APP, 'options.js'), encoding='utf-8') as handle:
    OPTIONS = {name: json.loads(value) for name, value in re.findall(r'const (\w+) = (\[.*?\]);\n', handle.read(), re.S)}
GIT = ['git', *OPTIONS['GIT_OPTIONS']]
FETCH = OPTIONS['FETCH']
EXACT = [FETCH, OPTIONS['FETCH_TARGETS'], ['remote', '-v'], ['worktree', 'list', '--porcelain']]
# One pull request, and the branch it goes into as its remote-tracking branch.
FETCH_PULL = re.compile(r'fetch\n--no-recurse-submodules\n--no-tags\n(?P<remote>[A-Za-z0-9_][A-Za-z0-9_./-]*)\nrefs/pull/[0-9]+/head\n'
                        r'\+refs/heads/(?P<base>[^\s:*?\[\\^~]+):refs/remotes/(?P=remote)/(?P=base)')
# The only thing the page may ask of gh, GitHub's command line tool: the open pull requests of one repository.
GH_PULLS = re.compile(r'pr\nlist\n-R\n[a-z0-9][a-z0-9.-]*/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\n--state\nopen\n--limit\n[0-9]+\n--json\n[A-Za-z,]+')
GH_PLACES = os.pathsep.join([os.environ.get('PATH', ''), '/opt/homebrew/bin', '/usr/local/bin'])
SECONDS = 200
PICK = ['osascript', '-e', 'tell me to activate', '-e', 'POSIX path of (choose folder with prompt "Choose a git repository")']
# These open in their usual app. Text opens in the text editor, so that no script runs, and Finder shows the rest.
VIEWED = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.bmp', '.tif', '.tiff', '.ico', '.pdf'}
# The settings of a repository can name programs that git runs on the content of files. These are the ones of Git LFS.
READS_CONTENT = {'status', 'diff', 'hash-object'}
LFS = {'git-lfs clean -- %f', 'git-lfs smudge -- %f', 'git-lfs smudge --skip -- %f', 'git-lfs filter-process', 'git-lfs filter-process --skip'}
children = set()  # the running commands, as functions that stop them
roots = set()  # repositories read since the start: only their files can be opened


def allowed(args):
    if not args or not all(isinstance(a, str) and '\0' not in a for a in args):
        return False
    if args in EXACT or FETCH_PULL.fullmatch('\n'.join(args)):
        return True
    if args[0] == 'hash-object':  # only for files on disk: its options could store them
        return args[1:2] == ['--']
    options = args[1:args.index('--')] if '--' in args else args[1:]
    # git accepts shortened long options, so refuse the prefixes of --output, --ext-diff and --textconv too.
    return args[0] in READS and not any(o.startswith(('--ou', '--ext', '--te', '--show-si')) for o in options)


def load_key():
    """The key that the page needs to use this server. Only this account can read the file it is kept in."""
    path = os.path.join(SUPPORT, 'key')
    try:
        if os.path.exists(path):
            info = os.stat(path)
            if info.st_uid == os.getuid() and not info.st_mode & 0o077:
                with open(path) as handle:
                    key = handle.read().strip()
                if len(key) >= 32:
                    return key
            os.remove(path)
        os.makedirs(SUPPORT, mode=0o700, exist_ok=True)
        key = secrets.token_urlsafe(32)
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as handle:
            handle.write(key)
        return key
    except OSError:
        return secrets.token_urlsafe(32)  # good until RedLine stops


KEY = load_key()


def proof(question):
    """Shows that this server has the key, without giving it away."""
    return hmac.new(KEY.encode(), question.encode(), hashlib.sha256).hexdigest().encode()


def without_filters(root):
    """The environment that turns off the content filters which the repository itself sets. Those of the person's own settings stay."""
    found = subprocess.run([*GIT, '-C', root, 'config', '--show-scope', '-z', '--get-regexp', r'^(filter\..*\.(clean|smudge|process)|lfs\.extension\..*)$'],
                           stdin=subprocess.DEVNULL, capture_output=True).stdout.decode('utf-8', 'surrogateescape').split('\0')
    names = set()
    for scope, setting in zip(found[::2], found[1::2]):
        key, _, program = setting.partition('\n')
        if scope in ('system', 'global', 'command'):
            continue
        if key.startswith('lfs.'):  # programs that Git LFS would run
            names.add('lfs')
        elif program not in LFS:
            names.add(key[len('filter.'):key.rindex('.')])
    settings = [(f'filter.{name}.{key}', value) for name in sorted(names) for key, value in (('clean', ''), ('smudge', ''), ('process', ''), ('required', 'false'))]
    first = int(os.environ.get('GIT_CONFIG_COUNT') or 0)
    env = {'GIT_CONFIG_COUNT': str(first + len(settings))} if settings else {}
    for i, (key, value) in enumerate(settings, first):
        env.update({f'GIT_CONFIG_KEY_{i}': key, f'GIT_CONFIG_VALUE_{i}': value})
    return env


def open_command(path, reveal=False, mac=MAC):
    """How to open a file without ever running it."""
    def is_text():
        with open(path, 'rb') as handle:
            return b'\0' not in handle.read(8192)
    if not reveal and os.path.isfile(path):
        if os.path.splitext(path)[1].lower() in VIEWED:
            return ['open' if mac else 'xdg-open', path]
        if mac and is_text():
            return ['open', '-t', path]
    return ['open', '-R', path] if mac else ['xdg-open', os.path.dirname(path)]


class Handler(BaseHTTPRequestHandler):
    timeout = 30  # for a request to arrive

    def log_message(self, *args):
        pass

    def reply(self, status, body=b'', kind='text/plain; charset=utf-8'):
        self.start(status, kind, len(body))
        if self.command != 'HEAD':
            self.wfile.write(body)

    def start(self, status, kind, length=None):
        self.send_response(status)
        self.send_header('Content-Type', kind)
        if length is not None:
            self.send_header('Content-Length', str(length))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Security-Policy', POLICY)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.end_headers()

    def do_GET(self):
        try:
            self.answer_get()
        except ValueError:  # an address that cannot be a path
            self.reply(400, b'Bad request')

    def answer_get(self):
        # The Host check stops a website from reaching this server under its own name.
        if self.headers.get('Host') not in HOSTS:
            return self.reply(403, b'Forbidden')
        path, _, question = self.path.partition('?')
        if path == '/api/ping':
            return self.reply(200, proof(question))
        file = os.path.realpath(os.path.join(APP, path.lstrip('/') or 'index.html'))
        kind = TYPES.get(os.path.splitext(file)[1])
        if not kind or not file.startswith(APP + os.sep) or not os.path.isfile(file):
            return self.reply(404, b'Not found')
        with open(file, 'rb') as handle:
            body = handle.read()
        self.reply(200, body, kind)

    do_HEAD = do_GET

    def do_POST(self):
        origin = self.headers.get('Origin')
        if self.headers.get('Host') not in HOSTS or (origin and origin not in {f'http://{h}' for h in HOSTS}) \
                or not secrets.compare_digest(self.headers.get('X-RedLine', '').encode(), KEY.encode()):
            return self.reply(403, b'Forbidden')
        try:
            length = int(self.headers.get('Content-Length', 0))
            body = json.loads(self.rfile.read(length)) if 0 < length <= 1 << 20 else None
            if not isinstance(body, dict):
                raise ValueError
            act = {'/api/info': self.info, '/api/git': self.git, '/api/gh': self.gh, '/api/pick': self.pick, '/api/open': self.open}[self.path]
        except (ValueError, KeyError, RecursionError):
            return self.reply(400, b'Bad request')
        except OSError:  # it did not arrive in time
            return
        self.connection.settimeout(None)
        try:
            act(body)
        except ValueError:  # text that cannot be a path or an argument
            self.reply(400, b'Bad request')
        except (BrokenPipeError, ConnectionResetError):
            pass

    def info(self, body):
        self.reply(200, json.dumps({'home': os.path.expanduser('~'), 'platform': sys.platform}).encode(), 'application/json')

    def git(self, body):
        root, args = body.get('root'), body.get('args')
        if not isinstance(root, str) or not isinstance(args, list) or not allowed(args):
            return self.reply(400, b'RedLine does not run this git command.')
        if not os.path.isdir(root):
            return self.reply(400, f'{root} is not a folder on this computer.'.encode())
        # No terminal: if git needs a password it fails with a message instead of waiting for one.
        env = {'GIT_TERMINAL_PROMPT': '0', **(without_filters(root) if args[0] in READS_CONTENT else {})}
        if self.run([*GIT, '-C', root, *args], env) == 0:
            roots.add(os.path.realpath(root))

    def gh(self, body):
        args = body.get('args')
        if not isinstance(args, list) or not all(isinstance(a, str) for a in args) or not GH_PULLS.fullmatch('\n'.join(args)):
            return self.reply(400, b'RedLine does not run this gh command.')
        program = shutil.which('gh', path=GH_PLACES)
        if not program:
            return self.reply(400, b'gh is not installed')
        self.run([program, *args], {'GH_PROMPT_DISABLED': '1', 'GH_NO_UPDATE_NOTIFIER': '1', 'NO_COLOR': '1'})

    def run(self, command, env):
        """Streams the output of a command to the page as it comes, then returns its exit code. Stops the command when the page leaves."""
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 env={**os.environ, **env}, start_new_session=True)

        def send_signal(number):
            try:
                os.killpg(child.pid, number)
            except (ProcessLookupError, PermissionError):
                pass

        def stop():
            send_signal(signal.SIGTERM)  # git then removes its lock files
            try:
                child.wait(3)
            except subprocess.TimeoutExpired:
                send_signal(signal.SIGKILL)
        children.add(stop)
        timer = threading.Timer(SECONDS, stop)
        timer.start()
        errors = []
        reader = threading.Thread(target=lambda: errors.extend(iter(lambda: child.stderr.read1(1 << 16), b'')), daemon=True)
        reader.start()
        ready = selectors.DefaultSelector()
        decoder = codecs.getincrementaldecoder('utf-8')('replace')
        send = lambda kind, data: self.wfile.write((json.dumps([kind, data]) + '\n').encode())
        try:
            self.start(200, 'application/x-ndjson')
            ready.register(child.stdout, selectors.EVENT_READ)
            ready.register(self.connection, selectors.EVENT_READ)
            while True:
                waiting = [key.fileobj for key, _ in ready.select()]
                if self.connection in waiting:
                    if not self.connection.recv(1, socket.MSG_PEEK):
                        raise ConnectionResetError
                    ready.unregister(self.connection)
                if child.stdout not in waiting:
                    continue
                chunk = os.read(child.stdout.fileno(), 1 << 16)
                text = decoder.decode(chunk, not chunk)
                if text:
                    send('out', text)
                if not chunk:
                    break
            code = child.wait()
            reader.join(3)  # a program that git left running, such as a shared ssh connection, can keep this open
            if errors:
                send('err', b''.join(errors).decode('utf-8', 'replace'))
            send('code', code)
            return code
        finally:
            timer.cancel()
            children.discard(stop)
            if child.poll() is None:
                stop()
            child.wait()
            ready.close()
            child.stdout.close()
            reader.join(3)
            if not reader.is_alive():
                child.stderr.close()

    def pick(self, body):
        if not MAC:
            return self.reply(400, b'The folder picker needs macOS. Type the path instead.')
        done = subprocess.run(PICK, capture_output=True, text=True)
        self.reply(200, json.dumps({'stdout': done.stdout, 'stderr': done.stderr, 'code': done.returncode}).encode(), 'application/json')

    def open(self, body):
        path = os.path.realpath(str(body.get('path', '')))
        if not os.path.exists(path) or not any(path.startswith(root + os.sep) for root in roots):
            return self.reply(400, b'This file is not in the open repository.')
        try:
            done = subprocess.run(open_command(path, bool(body.get('reveal'))), capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired) as error:
            return self.reply(500, str(error).encode())
        self.reply(200) if done.returncode == 0 else self.reply(500, (done.stderr.strip() or 'The file could not be opened.').encode())


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class Server6(Server):
    address_family = socket.AF_INET6


def show(address):
    address = f'{address}/#key={KEY}'
    if '--no-browser' in sys.argv:
        print(f'Open {address}', flush=True)
    elif MAC:  # through its input, because every account can see the arguments of a running program
        subprocess.run(['osascript', '-'], input=f'open location "{address}"', capture_output=True, text=True)
    else:
        webbrowser.open(address)


def is_ours():
    """Whether the server on this port is a RedLine of this account. Another account must not get the key."""
    question = secrets.token_hex(16)
    try:
        direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        return hmac.compare_digest(direct.open(f'http://127.0.0.1:{PORT}/api/ping?{question}', timeout=3).read(), proof(question))
    except (OSError, http.client.HTTPException):
        return False


def main():
    address = f'http://localhost:{PORT}'
    taken = f'Port {PORT} is used by another program or another account. Close it, or start RedLine on another one: ' \
            f'REDLINE_PORT=8796 python3 "{os.path.realpath(__file__)}"'
    try:
        servers = [Server(('127.0.0.1', PORT), Handler)]
    except OSError:
        if not is_ours():
            sys.exit(taken)
        print(f'RedLine is already running at {address}')
        return show(address)
    try:  # localhost is also ::1, so nobody else may answer there
        servers.append(Server6(('::1', PORT), Handler))
    except OSError as error:
        if error.errno == errno.EADDRINUSE:
            sys.exit(taken)

    def stop(*_):
        raise KeyboardInterrupt
    for number in (signal.SIGTERM, signal.SIGHUP):  # SIGHUP: the Terminal window was closed
        signal.signal(number, stop)
    try:
        for server in servers[1:]:
            threading.Thread(target=server.serve_forever, daemon=True).start()
        print(f'RedLine is running at {address}\nKeep this window open. Press Control-C to stop.', flush=True)
        show(address)
        servers[0].serve_forever()
    except KeyboardInterrupt:
        print('\nRedLine stopped.')
    finally:
        for stop_child in list(children):
            stop_child()


if __name__ == '__main__':
    main()
