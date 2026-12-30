#!/usr/bin/env python3
"""RedLine: review git changes in the browser. Serves only this computer; needs Python 3.9+ and git, and gh to list pull requests."""
import codecs, html, json, os, re, secrets, shutil, signal, subprocess, sys, threading, urllib.request, webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get('REDLINE_PORT', '8795'))
APP = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'app')
MAC = sys.platform == 'darwin'
TOKEN = secrets.token_urlsafe(32)
HOSTS = {f'localhost:{PORT}', f'127.0.0.1:{PORT}'}
TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2'}
POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

# Everything the page may ask of git. All of it only reads, except the two forms of fetch.
READS = {'rev-parse', 'symbolic-ref', 'status', 'diff', 'log', 'for-each-ref', 'rev-list', 'ls-tree', 'ls-files', 'merge-base'}
FETCH = ['fetch', '--all', '--prune', '--no-recurse-submodules']
GIT = ['git', '--no-pager', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false',
       '-c', 'log.showSignature=false', '-c', 'color.ui=false', '-c', 'diff.suppressBlankEmpty=false']
EXACT = [FETCH, ['remote', '-v'], ['worktree', 'list', '--porcelain']]
# One pull request, and the branch it goes into as its remote-tracking branch.
FETCH_PULL = re.compile(r'fetch\n--no-recurse-submodules\n--no-tags\n(?P<remote>[A-Za-z0-9_][A-Za-z0-9_./-]*)\nrefs/pull/[0-9]+/head\n'
                        r'\+refs/heads/(?P<base>[^\s:*?\[\\^~]+):refs/remotes/(?P=remote)/(?P=base)')
# The only thing the page may ask of gh, GitHub's command line tool: the open pull requests of one repository.
GH_PULLS = re.compile(r'pr\nlist\n-R\n[a-z0-9][a-z0-9.-]*/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\n--state\nopen\n--limit\n[0-9]+\n--json\n[A-Za-z,]+')
GH_PLACES = os.pathsep.join([os.environ.get('PATH', ''), '/opt/homebrew/bin', '/usr/local/bin'])
SECONDS = 200
PICK = ['osascript', '-e', 'tell me to activate', '-e', 'POSIX path of (choose folder with prompt "Choose a git repository")']
# Opening one of these would run it, so Finder shows it instead.
RUNS = {'.app', '.command', '.tool', '.terminal', '.scpt', '.scptd', '.applescript', '.workflow', '.action', '.pkg', '.mpkg', '.dmg', '.jar',
        '.webloc', '.inetloc', '.fileloc', '.url', '.mobileconfig', '.prefpane', '.exe', '.bat'}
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


class Handler(BaseHTTPRequestHandler):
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
        # The Host check stops a website from reaching this server under its own name.
        if self.headers.get('Host') not in HOSTS:
            return self.reply(403, b'Forbidden')
        path = self.path.split('?')[0]
        if path == '/api/ping':
            return self.reply(200, b'RedLine')
        file = os.path.realpath(os.path.join(APP, path.lstrip('/') or 'index.html'))
        kind = TYPES.get(os.path.splitext(file)[1])
        if not kind or not file.startswith(APP + os.sep) or not os.path.isfile(file):
            return self.reply(404, b'Not found')
        with open(file, 'rb') as handle:
            body = handle.read()
        if path in ('/', '/index.html'):
            info = json.dumps({'token': TOKEN, 'home': os.path.expanduser('~'), 'platform': sys.platform})
            body = body.replace(b'__REDLINE__', html.escape(info).encode())
        self.reply(200, body, kind)

    do_HEAD = do_GET

    def do_POST(self):
        origin = self.headers.get('Origin')
        if self.headers.get('Host') not in HOSTS or (origin and origin not in {f'http://{h}' for h in HOSTS}) \
                or not secrets.compare_digest(self.headers.get('X-RedLine', '').encode(), TOKEN.encode()):
            return self.reply(403, b'Forbidden')
        try:
            body = json.loads(self.rfile.read(min(int(self.headers.get('Content-Length', 0)), 1 << 20)))
            act = {'/api/git': self.git, '/api/gh': self.gh, '/api/pick': self.pick, '/api/open': self.open}[self.path]
        except (ValueError, KeyError):
            return self.reply(400, b'Bad request')
        try:
            act(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def git(self, body):
        root, args = body.get('root'), body.get('args')
        if not isinstance(root, str) or not isinstance(args, list) or not allowed(args):
            return self.reply(400, b'RedLine does not run this git command.')
        if not os.path.isdir(root):
            return self.reply(400, f'{root} is not a folder on this computer.'.encode())
        # No terminal: if git needs a password it fails with a message instead of waiting for one.
        if self.run([*GIT, '-C', root, *args], {'GIT_TERMINAL_PROMPT': '0'}) == 0:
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
        """Streams the output of a command to the page as it comes, then returns its exit code."""
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 env={**os.environ, **env}, start_new_session=True)

        def stop():
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        timer = threading.Timer(SECONDS, stop)
        timer.start()
        errors = []
        reader = threading.Thread(target=lambda: errors.append(child.stderr.read()))
        reader.start()
        decoder = codecs.getincrementaldecoder('utf-8')('replace')
        send = lambda kind, data: self.wfile.write((json.dumps([kind, data]) + '\n').encode())
        try:
            self.start(200, 'application/x-ndjson')
            while True:
                chunk = child.stdout.read1(1 << 16)
                text = decoder.decode(chunk, not chunk)
                if text:
                    send('out', text)
                if not chunk:
                    break
            reader.join()
            code = child.wait()
            if errors[0]:
                send('err', errors[0].decode('utf-8', 'replace'))
            send('code', code)
            return code
        finally:
            timer.cancel()
            if child.poll() is None:
                stop()
            child.wait()
            reader.join()
            child.stdout.close()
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
        reveal = body.get('reveal') or os.path.isdir(path) or os.access(path, os.X_OK) or os.path.splitext(path)[1].lower() in RUNS
        command = ['open', *(['-R'] if reveal else []), path] if MAC else ['xdg-open', os.path.dirname(path) if reveal else path]
        try:
            done = subprocess.run(command, capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired) as error:
            return self.reply(500, str(error).encode())
        self.reply(200) if done.returncode == 0 else self.reply(500, (done.stderr.strip() or 'The file could not be opened.').encode())


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    address = f'http://localhost:{PORT}'
    show = '--no-browser' not in sys.argv
    try:
        server = Server(('127.0.0.1', PORT), Handler)
    except OSError:
        try:
            direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            running = direct.open(f'http://127.0.0.1:{PORT}/api/ping', timeout=3).read() == b'RedLine'
        except OSError:
            running = False
        if not running:
            sys.exit(f'Port {PORT} is used by another program. Start RedLine on another one: REDLINE_PORT=8796 python3 "{os.path.realpath(__file__)}"')
        print(f'RedLine is already running at {address}')
        if show:
            webbrowser.open(address)
        return
    print(f'RedLine is running at {address}\nKeep this window open. Press Control-C to stop.', flush=True)
    if show:
        webbrowser.open(address)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nRedLine stopped.')


if __name__ == '__main__':
    main()
