"""Exercise the public-site handler and browser cookie jar without network access."""
from http.client import HTTPResponse
from http.cookiejar import CookieJar
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.request import Request

import server


HOST = 'portal.test'
ORIGIN = 'https://' + HOST
ADMIN = '<main data-workspace-page-header><h1>مدیریت سامانه</h1></main>'.encode()
ROTATED = ('rasta_session=rotated; Path=/; Expires=Fri, 01 Jan 2100 00:00:00 GMT; '
           'Max-Age=600; Secure; HttpOnly; SameSite=strict')
ENDED = 'rasta_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT'


class Wire:
    def __init__(self, data):
        self.input = BytesIO(data)
        self.output = BytesIO()

    def makefile(self, *args):
        return self.input

    def sendall(self, data):
        self.output.write(data)


def response(data):
    reply = HTTPResponse(Wire(data))
    reply.begin()
    return reply


def portal(*cookies, status=200, body=ADMIN, mime='text/html'):
    headers = ''.join(f'Set-Cookie: {cookie}\r\n' for cookie in cookies)
    return response((f'HTTP/1.1 {status} Stub\r\nContent-Type: {mime}\r\n'
                     f'X-Private: discard\r\n{headers}\r\n').encode() + body)


class SessionRelayTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory(dir=server.ROOT)
        self.addCleanup(directory.cleanup)
        self.enterContext(patch.object(server, 'DB', str(Path(directory.name) / 'test.db')))
        self.enterContext(patch.dict(server.HOSTS, {HOST: 3200}, clear=True))
        self.connection = self.enterContext(patch.object(server, 'HTTPConnection'))
        self.client = self.connection.return_value
        server.init()

    def request(self, path='/site/requests', cookie='rasta_session=spent', method='GET',
                origin=ORIGIN, host=HOST, body=b''):
        wire = Wire((f'{method} {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\n'
                     f'Cookie: {cookie}\r\nContent-Type: application/json\r\n'
                     f'Content-Length: {len(body)}\r\n\r\n').encode() + body)
        server.Site(wire, ('127.0.0.1', 12345), None)
        raw = wire.output.getvalue()
        if method == 'HEAD':
            self.assertEqual(raw.partition(b'\r\n\r\n')[2], b'')
        reply = response(raw)
        self.assertEqual(reply.headers['Cache-Control'], 'no-store')
        self.assertNotIn('X-Private', reply.headers)
        return reply

    def test_browser_keeps_access_after_shared_refresh_expires(self):
        elapsed = 0

        def refresh():
            cookie = self.client.request.call_args.kwargs['headers']['Cookie']
            if cookie == 'rasta_session=rotated':
                return portal()
            if cookie == 'rasta_session=spent' and elapsed < 30:
                return portal('other=private', ROTATED, 'rasta_session_copy=private')
            return portal(ENDED, status=307)

        self.client.getresponse.side_effect = refresh
        first = self.request(cookie='other=private; rasta_session=spent')
        self.assertEqual(first.status, 200)
        self.connection.assert_called_once_with('127.0.0.1', 3200, timeout=10)
        self.assertEqual(self.client.request.call_args.args, ('GET', '/platform'))
        self.assertEqual(first.headers.get_all('Set-Cookie'), [ROTATED])
        self.assertNotIn(b'rotated', first.read())
        browser = CookieJar()
        request = Request(ORIGIN + '/site/requests')
        browser.extract_cookies(first, request)
        elapsed = 31
        self.assertEqual(self.request().status, 403)
        browser.add_cookie_header(request)
        later = self.request(cookie=request.get_header('Cookie'))
        self.assertEqual(later.status, 200)
        self.assertNotIn('Set-Cookie', later.headers)

    def test_expiry_on_redirect_clears_session_even_on_login_page(self):
        browser = CookieJar()
        request = Request(ORIGIN + '/site/manage')
        browser.extract_cookies(portal(ROTATED), request)
        self.assertEqual(len(browser), 1)
        self.client.getresponse.return_value = portal('other=private', ENDED, status=307)
        reply = self.request('/site/manage', cookie='rasta_session=rotated')
        self.assertEqual(reply.status, 403)
        self.assertEqual(reply.headers.get_all('Set-Cookie'), [ENDED])
        browser.extract_cookies(reply, request)
        self.assertEqual(len(browser), 0)

    def test_renewal_never_grants_access(self):
        for upstream in (portal(ROTATED, body=b'NEXT_REDIRECT' + ADMIN),
                         portal(ROTATED, mime='text/plain'), portal(ROTATED, status=403)):
            self.client.getresponse.return_value = upstream
            reply = self.request()
            self.assertEqual(reply.status, 403)
            self.assertNotIn(b'rows', reply.read())
            self.assertEqual(reply.headers.get_all('Set-Cookie'), [ROTATED])

    def test_denied_write_does_not_change_content(self):
        cleared = 'rasta_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=strict'
        self.client.getresponse.return_value = portal(cleared, body=b'not an admin')
        reply = self.request('/site/content', method='POST', body=b'{"headline":"forbidden"}')
        self.assertEqual(reply.status, 403)
        self.assertEqual(reply.headers.get_all('Set-Cookie'), [cleared])
        self.assertNotIn(b'forbidden', self.request('/site/content').read())

    def test_renewal_survives_head_writes_and_local_errors(self):
        for method, path, body, status in (
            ('HEAD', '/site/manage', b'', 200),
            ('POST', '/site/content', b'{"headline":"Example"}', 200),
            ('POST', '/site/status', b'{}', 400),
            ('GET', '/site/requests?page=bad', b'', 400),
            ('GET', '/site/status', b'', 404),
        ):
            with self.subTest(path=path):
                self.client.getresponse.return_value = portal(ROTATED)
                reply = self.request(path, method=method, body=body)
                self.assertEqual(reply.status, status)
                self.assertEqual(reply.headers.get_all('Set-Cookie'), [ROTATED])

    def test_upstream_body_failure_keeps_headers_but_denies_data(self):
        upstream = portal(ROTATED)
        self.client.getresponse.return_value = upstream
        with patch.object(upstream, 'read', side_effect=TimeoutError):
            reply = self.request()
        self.assertEqual(reply.status, 503)
        self.assertEqual(reply.headers.get_all('Set-Cookie'), [ROTATED])
        self.assertNotIn(b'rows', reply.read())

    def test_no_untrusted_or_combined_cookie_headers(self):
        self.client.getresponse.return_value = portal(
            'other=rasta_session=trap', 'Rasta_session=trap', 'rasta_session_extra=trap',
            'rasta_session=trap; Path=/, other=trap', 'rasta_session=trap; Domain=portal.test',
            'rasta_session=trap; Path=/\r\n folded=trap')
        reply = self.request()
        self.assertEqual(reply.status, 200)
        self.assertNotIn('Set-Cookie', reply.headers)

    def test_pre_auth_denials_and_public_reads_cannot_relay(self):
        for reply, status in (
            (self.request(host='wrong.test'), 403),
            (self.request('/site/content', method='POST', origin='https://wrong.test'), 403),
            (self.request(cookie='other=private'), 403),
            (self.request('/site/content'), 200),
        ):
            self.assertEqual(reply.status, status)
            self.assertNotIn('Set-Cookie', reply.headers)
        self.connection.assert_not_called()


if __name__ == '__main__':
    unittest.main()
