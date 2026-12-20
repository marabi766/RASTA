"""Exercise the domain snippet against loopback-only handlers, without credentials."""

import http.client
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import unittest

DOMAIN = 'https://iranrasta.com'
SNIPPET = Path(__file__).with_name('nginx.conf.example')


def listener():
    sock = socket.socket()
    sock.bind(('127.0.0.1', 0))
    return sock


@unittest.skipUnless(shutil.which('nginx') and os.environ.get('RASTA_NGINX_TEST') == '1',
                     'Run explicitly with nginx as an unprivileged user on private loopback')
class LandingRoutes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.geteuid() == 0:
            raise RuntimeError('Use an unprivileged isolated test account')
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        work = Path(temp.name)
        with listener() as front, listener() as web, listener() as cms:
            cls.port, portal, public = [s.getsockname()[1] for s in (front, web, cms)]
        snippet = (SNIPPET.read_text()
                   .replace('127.0.0.1:3200', '127.0.0.1:' + str(portal))
                   .replace('127.0.0.1:3288', '127.0.0.1:' + str(public))
                   .replace('landing_port 3200;', f'landing_port {portal};')
                   .replace('landing_port 3288;', f'landing_port {public};')
                   .replace('/var/log/nginx/rasta-error.log', 'stderr'))
        settings = """
            error_log stderr warn;
            pid nginx.pid;
            daemon off;
            events {}
            http {
                access_log off;
                client_body_temp_path client;
                fastcgi_temp_path fastcgi;
                proxy_temp_path proxy;
                scgi_temp_path scgi;
                uwsgi_temp_path uwsgi;
                server {
                    listen 127.0.0.1:FRONT;
                    server_name iranrasta.com;
                    absolute_redirect off;
                    proxy_redirect off;
                    SNIPPET
                    location / { proxy_pass http://127.0.0.1:WEB; }
                }
                server {
                    listen 127.0.0.1:WEB;
                    absolute_redirect off;
                    location = /login { return 307 /; }
                    location = /account/recovery { return 307 https://localhost:3200/; }
                    location = /auth/callback {
                        if ($arg_deep) { return 307 https://iranrasta.com/orders?ctx=fixture; }
                        if ($arg_error) { return 307 /login?error=fixture; }
                        return 307 https://iranrasta.com/;
                    }
                    location / { return 200 "portal:$request_method:$request_uri"; }
                }
                server {
                    listen 127.0.0.1:CMS;
                    location / { return 200 "public:$request_method:$request_uri"; }
                }
            }
        """.replace('SNIPPET', snippet).replace('FRONT', str(cls.port)).replace(
            ':WEB;', ':' + str(portal) + ';').replace(':CMS;', ':' + str(public) + ';')
        (work / 'nginx.conf').write_text(settings)
        cmd = ['nginx', '-p', temp.name + '/', '-c', 'nginx.conf', '-e', 'stderr']
        subprocess.run(cmd + ['-t'], check=True, timeout=8)
        child = subprocess.Popen(cmd, cwd=work)
        cls.addClassCleanup(child.wait, timeout=4)
        cls.addClassCleanup(child.terminate)
        for _ in range(100):
            if child.poll() is not None:
                raise RuntimeError('Nginx exited')
            try:
                with socket.create_connection(('127.0.0.1', cls.port), timeout=1):
                    return
            except OSError:
                time.sleep(.03)
        raise RuntimeError('No listener')

    def route(self, url='/', method='GET', **headers):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)
        try:
            conn.request(method, url, headers={'Host': 'iranrasta.com', **headers})
            response = conn.getresponse()
            return (response.status, response.getheader('Location') or response.read().decode())
        finally:
            conn.close()

    def test_landing_with_and_without_a_cookie(self):
        for headers in ({}, {'Cookie': 'rasta_session=fixture'},
                        {'Referer': DOMAIN + '/site/forms'}, {'Referer': DOMAIN + '/admin'},
                        {'Referer': DOMAIN + '/'}, {'Referer': 'https://other.invalid/orders'},
                        {'Referer': DOMAIN + '/orders', 'Sec-Fetch-Site': 'none'}):
            with self.subTest(headers=headers):
                self.assertEqual(self.route(**headers), (200, 'public:GET:/'))
        self.assertEqual(self.route('/?source=link'), (200, 'public:GET:/?source=link'))
        self.assertEqual(self.route('/site/'), (200, 'public:GET:/site/'))
        self.assertEqual(self.route('/admin'), (200, 'public:GET:/admin'))

    def test_dashboard_and_native_navigation(self):
        self.assertEqual(self.route('/portal'), (200, 'portal:GET:/'))
        self.assertEqual(self.route('/portal/'), (308, '/portal'))
        self.assertEqual(self.route('/portal?ctx=fixture'), (200, 'portal:GET:/?ctx=fixture'))
        self.assertEqual(self.route('/?ctx=fixture', Referer=DOMAIN + '/orders/1'),
                         (307, '/portal?ctx=fixture'))
        self.assertEqual(self.route('/', **{'Referer': DOMAIN + '/portal',
                                           'Sec-Fetch-Site': 'same-origin'}), (307, '/portal'))
        self.assertEqual(self.route('/', 'POST', Referer=DOMAIN + '/wallet'), (200, 'portal:POST:/'))
        self.assertEqual(self.route('/?_rsc=a', RSC='1', Referer=DOMAIN + '/orders'),
                         (200, 'portal:GET:/?_rsc=a'))

    def test_default_redirects_do_not_swallow_deep_links_or_errors(self):
        for path in ['/login', '/auth/callback', '/account/recovery']:
            self.assertEqual(self.route(path), (307, DOMAIN + '/portal'))
        self.assertEqual(self.route('/auth/callback?deep=1'), (307, DOMAIN + '/orders?ctx=fixture'))
        self.assertEqual(self.route('/auth/callback?error=1'), (307, '/login?error=fixture'))


if __name__ == '__main__':
    unittest.main()
