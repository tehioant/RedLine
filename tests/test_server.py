import http.client, http.server, json, os, socket, stat, subprocess, sys, tempfile, threading, time, unittest

HOME = tempfile.TemporaryDirectory()
ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
with socket.socket() as probe:
    probe.bind(('127.0.0.1', 0))
    PORT = probe.getsockname()[1]
os.environ.update(HOME=HOME.name, XDG_CONFIG_HOME=os.path.join(HOME.name, 'config'), REDLINE_PORT=str(PORT), GIT_CONFIG_NOSYSTEM='1',
                  GIT_CONFIG_GLOBAL=os.path.join(HOME.name, 'gitconfig'))
sys.path.insert(0, ROOT)
import server  # noqa: E402


def git(root, *args, **env):
    return subprocess.run(['git', '-C', root, *args], env={**os.environ, **env}, check=True, capture_output=True, text=True).stdout


def script(name, text):
    path = os.path.join(HOME.name, name)
    with open(path, 'w') as handle:
        handle.write(f'#!/bin/sh\n{text}\n')
    os.chmod(path, 0o755)
    return path


def repository(name):
    root = os.path.join(HOME.name, name)
    git(HOME.name, 'init', '-q', root)
    return root


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.child = subprocess.Popen([sys.executable, os.path.join(ROOT, 'server.py'), '--no-browser'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        cls.said = cls.child.stdout.readline() + cls.child.stdout.readline() + cls.child.stdout.readline()

    @classmethod
    def tearDownClass(cls):
        cls.child.terminate()
        cls.errors = cls.child.communicate()[1]
        assert not cls.errors, cls.errors

    def post(self, path, body, headers=None, raw=None):
        connection = http.client.HTTPConnection('127.0.0.1', PORT, timeout=10)
        self.addCleanup(connection.close)
        connection.request('POST', path, raw if raw is not None else json.dumps(body), {'Host': f'localhost:{PORT}', 'X-RedLine': server.KEY, **(headers or {})})
        response = connection.getresponse()
        return response.status, response.read()

    def test_the_page_holds_no_key_and_requests_need_it(self):
        connection = http.client.HTTPConnection('127.0.0.1', PORT)
        connection.request('GET', '/', headers={'Host': f'localhost:{PORT}'})
        self.assertNotIn(server.KEY.encode(), connection.getresponse().read())
        connection.close()
        self.assertIn(server.KEY, self.said)
        self.assertEqual(self.post('/api/info', {})[0], 200)
        self.assertEqual(self.post('/api/info', {}, {'X-RedLine': 'wrong'})[0], 403)
        self.assertEqual(self.post('/api/info', {}, {'X-RedLine': ''})[0], 403)
        self.assertEqual(self.post('/api/info', {}, {'Origin': 'http://example.com'})[0], 403)
        self.assertEqual(self.post('/api/info', {}, {'Host': 'example.com'})[0], 403)

    def test_only_this_account_can_read_the_key_and_it_stays_the_same(self):
        path = os.path.join(server.SUPPORT, 'key')
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual(server.load_key(), server.KEY)

    def test_malformed_requests_are_refused(self):
        for raw in ('[]', '1', '', '{', '"text"'):
            self.assertEqual(self.post('/api/git', None, raw=raw)[0], 400, raw)
        self.assertEqual(self.post('/api/git', None, {'Content-Length': '-5'}, raw='')[0], 400)
        self.assertEqual(self.post('/api/nothing', {})[0], 400)
        self.assertEqual(self.post('/api/git', None, raw='[' * 100000)[0], 400)
        for path in ('\ud800', 'a\0b'):
            self.assertEqual(self.post('/api/open', {'path': path})[0], 400)
            self.assertEqual(self.post('/api/git', {'root': path, 'args': ['status']})[0], 400)
            self.assertEqual(self.post('/api/git', {'root': HOME.name, 'args': ['log', path]})[0], 400)
        with socket.create_connection(('127.0.0.1', PORT)) as connection:
            connection.sendall(f'GET /a\0b HTTP/1.0\r\nHost: localhost:{PORT}\r\n\r\n'.encode())
            self.assertIn(b' 400 ', connection.recv(1000))

    def test_only_listed_git_commands_run(self):
        root = repository('commands')
        for args in (['push'], ['diff', '--output=x'], ['diff', '--ext-diff'], ['hash-object', '-w', '--', 'x'], ['hash-object', '--stdin'], ['fetch', 'origin'], ['config', '-l'], []):
            self.assertEqual(self.post('/api/git', {'root': root, 'args': args})[0], 400, args)
        self.assertEqual(self.post('/api/git', {'root': root, 'args': ['status']})[0], 200)

    def test_git_stops_when_the_page_leaves(self):
        root, pid = repository('cancel'), os.path.join(HOME.name, 'pid')
        git(root, 'remote', 'add', 'origin', 'ssh://nowhere/x')
        git(root, 'config', 'core.sshCommand', script('ssh', f'echo $$ > "{pid}"; exec sleep 60'))
        connection = socket.create_connection(('127.0.0.1', PORT))
        body = json.dumps({'root': root, 'args': server.FETCH})
        connection.sendall(f'POST /api/git HTTP/1.1\r\nHost: localhost:{PORT}\r\nX-RedLine: {server.KEY}\r\nContent-Length: {len(body)}\r\n\r\n{body}'.encode())
        self.wait_for(lambda: os.path.exists(pid) and os.path.getsize(pid))
        with open(pid) as handle:
            number = int(handle.read())
        self.assertTrue(self.is_running(number))
        connection.close()
        self.wait_for(lambda: not self.is_running(number))

    def test_both_addresses_of_localhost_are_taken(self):
        try:
            with socket.socket(socket.AF_INET6) as connection:
                connection.bind(('::1', 0))
        except OSError:
            self.skipTest('no IPv6 here')
        with socket.create_connection(('::1', PORT)) as connection:
            connection.sendall(f'GET /api/ping?x HTTP/1.0\r\nHost: localhost:{PORT}\r\n\r\n'.encode())
            self.assertIn(b' 200 ', connection.recv(1000))

    @staticmethod
    def is_running(number):
        try:
            os.kill(number, 0)
        except ProcessLookupError:
            return False
        try:  # a stopped program that nobody collected yet still has a number
            with open(f'/proc/{number}/stat') as handle:
                return handle.read().rsplit(')', 1)[1].split()[0] != 'Z'
        except OSError:
            return not os.path.isdir('/proc/self')  # macOS has no /proc

    def wait_for(self, check):
        end = time.time() + 5
        while not check():
            self.assertLess(time.time(), end, 'took too long')
            time.sleep(.05)


class StartTest(unittest.TestCase):
    def start(self, port):
        return subprocess.run([sys.executable, os.path.join(ROOT, 'server.py'), '--no-browser'], env={**os.environ, 'REDLINE_PORT': str(port)},
                              capture_output=True, text=True, timeout=15)

    def test_the_key_is_not_given_to_a_server_of_someone_else(self):
        class Fake(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'RedLine')

            def log_message(self, *args):
                pass
        fake = http.server.HTTPServer(('127.0.0.1', 0), Fake)
        threading.Thread(target=fake.serve_forever, daemon=True).start()
        self.addCleanup(fake.server_close)
        self.addCleanup(fake.shutdown)
        done = self.start(fake.server_port)
        self.assertEqual(done.returncode, 1)
        self.assertNotIn(server.KEY, done.stdout + done.stderr)

    def test_a_second_start_opens_the_first_and_stopping_ends_its_commands(self):
        root, pid = repository('stopping'), os.path.join(HOME.name, 'pid2')
        git(root, 'remote', 'add', 'origin', 'ssh://nowhere/x')
        git(root, 'config', 'core.sshCommand', script('ssh2', f'echo $$ > "{pid}"; exec sleep 60'))
        with socket.socket() as free:
            free.bind(('127.0.0.1', 0))
            port = free.getsockname()[1]
        child = subprocess.Popen([sys.executable, os.path.join(ROOT, 'server.py'), '--no-browser'], env={**os.environ, 'REDLINE_PORT': str(port)}, stdout=subprocess.PIPE, text=True)
        self.addCleanup(child.stdout.close)
        child.stdout.readline()
        again = self.start(port)
        self.assertEqual(again.returncode, 0)
        self.assertIn('already running', again.stdout)
        self.assertIn(server.KEY, again.stdout)
        with socket.create_connection(('127.0.0.1', port)) as connection:
            body = json.dumps({'root': root, 'args': server.FETCH})
            connection.sendall(f'POST /api/git HTTP/1.0\r\nHost: localhost:{port}\r\nX-RedLine: {server.KEY}\r\nContent-Length: {len(body)}\r\n\r\n{body}'.encode())
            end = time.time() + 5
            while not (os.path.exists(pid) and os.path.getsize(pid)) and time.time() < end:
                time.sleep(.05)
            with open(pid) as handle:
                number = int(handle.read())
            child.terminate()
            child.wait(10)
        self.assertFalse(ServerTest.is_running(number))


class FilterTest(unittest.TestCase):
    def test_programs_set_by_the_repository_do_not_run(self):
        root, proof = repository('filters'), os.path.join(HOME.name, 'ran')
        program = script('clean', f'touch "{proof}"; cat')
        for name in ('evil', 'odd=na.me'):
            git(root, 'config', f'filter.{name}.clean', program)
            git(root, 'config', f'filter.{name}.required', 'true')
        for name, text in (('.gitattributes', '*.txt filter=evil\n'), ('a.txt', 'a\n')):
            with open(os.path.join(root, name), 'w') as handle:
                handle.write(text)
        git(root, 'add', 'a.txt', **server.without_filters(root))
        self.assertFalse(os.path.exists(proof))
        git(root, 'rm', '-q', '--cached', 'a.txt')
        git(root, 'add', 'a.txt')
        self.assertTrue(os.path.exists(proof), 'without the settings the program does run')
        self.assertIn('filter.odd=na.me.clean', server.without_filters(root).values())

    def test_git_lfs_and_personal_filters_stay(self):
        root = repository('lfs')
        self.assertEqual(server.without_filters(root), {})
        git(root, 'config', 'filter.lfs.clean', 'git-lfs clean -- %f')
        git(root, 'config', 'filter.lfs.process', 'git-lfs filter-process')
        git(root, 'config', '--global', 'filter.mine.clean', 'cat')
        self.assertEqual(server.without_filters(root), {})
        git(root, 'config', 'lfs.extension.odd.clean', 'evil')
        self.assertIn('filter.lfs.clean', server.without_filters(root).values())
        git(root, 'config', '--remove-section', 'lfs.extension.odd')
        self.assertEqual(server.without_filters(root), {})
        git(root, 'config', 'filter.lfs.process', 'git-lfs filter-process; evil')
        self.assertIn('filter.lfs.process', server.without_filters(root).values())


class OpenTest(unittest.TestCase):
    def test_nothing_that_is_opened_can_run(self):
        def file(name, data):
            path = os.path.join(HOME.name, name)
            with open(path, 'wb') as handle:
                handle.write(data)
            return path
        for name in ('a.py', 'a.command', 'a.html', 'a.ts', 'Makefile'):
            path = file(name, b'text')
            self.assertEqual(server.open_command(path, mac=True), ['open', '-t', path])
        image, program = file('a.PNG', b'\0'), file('a.jar', b'\0')
        self.assertEqual(server.open_command(image, mac=True), ['open', image])
        self.assertEqual(server.open_command(program, mac=True), ['open', '-R', program])
        self.assertEqual(server.open_command(HOME.name, mac=True), ['open', '-R', HOME.name])
        self.assertEqual(server.open_command(image, reveal=True, mac=True), ['open', '-R', image])


if __name__ == '__main__':
    unittest.main()
