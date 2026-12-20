"""Exercise the public-site handler and browser cookie jar without network access."""
from contextlib import closing
from http.client import HTTPResponse
from http.cookiejar import CookieJar
from io import BytesIO
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.request import Request

import server


HOST = 'portal.test'
IP_HOST = '192.0.2.10'
PORTALS = {HOST: 3200, IP_HOST: 3201}
SESSIONS = {HOST: 'rasta_session=domain_admin', IP_HOST: 'rasta_session=ip_admin'}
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


class SiteTestCase(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory(dir=server.ROOT)
        self.addCleanup(directory.cleanup)
        self.enterContext(patch.object(server, 'DB', str(Path(directory.name) / 'test.db')))
        self.enterContext(patch.dict(server.HOSTS, PORTALS, clear=True))
        self.connection = self.enterContext(patch.object(server, 'HTTPConnection'))
        self.client = self.connection.return_value
        server.init()

    def request(self, path='/site/requests', cookie='rasta_session=spent', method='GET',
                origin=ORIGIN, host=HOST, body=b'', address='127.0.0.1'):
        wire = Wire((f'{method} {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\n'
                     f'Cookie: {cookie}\r\nContent-Type: application/json\r\n'
                     f'Content-Length: {len(body)}\r\n\r\n').encode() + body)
        server.Site(wire, (address, 12345), None)
        raw = wire.output.getvalue()
        if method == 'HEAD':
            self.assertEqual(raw.partition(b'\r\n\r\n')[2], b'')
        reply = response(raw)
        self.assertEqual(reply.headers['Cache-Control'], 'no-store')
        self.assertNotIn('X-Private', reply.headers)
        return reply


class InquiryIsolationTest(SiteTestCase):
    def setUp(self):
        super().setUp()
        self.client.getresponse.side_effect = self.authenticate

    def authenticate(self):
        headers = self.client.request.call_args.kwargs['headers']
        host = headers['Host']
        self.assertEqual(headers['X-Forwarded-Host'], host)
        self.assertEqual(self.connection.call_args.args, ('127.0.0.1', PORTALS[host]))
        return portal() if headers['Cookie'] == SESSIONS[host] else portal(status=403)

    def submit(self, site, name, address='127.0.0.1', **extra):
        body = json.dumps(dict(name=name, phone='02100000000', **extra)).encode()
        return self.request('/site/contact', method='POST', host=site, cookie='',
                            origin='https://' + site, body=body, address=address)

    def listing(self, host, page=1):
        reply = self.request(f'/site/requests?page={page}', host=host,
                             origin='https://' + host, cookie=SESSIONS[host])
        self.assertEqual(reply.status, 200)
        return json.load(reply)

    def update(self, site, inquiry_id, **extra):
        body = json.dumps(dict(id=inquiry_id, status='closed', **extra)).encode()
        return self.request('/site/status', method='POST', host=site,
                            origin='https://' + site, cookie=SESSIONS[site], body=body)

    def test_only_validated_host_owns_contact_after_restart(self):
        for owner, other in ((HOST, IP_HOST), (IP_HOST, HOST)):
            reply = self.submit(owner, 'Contact ' + owner, host=other, site_host=other, organization=other)
            self.assertEqual(reply.status, 201)
        server.init()
        for owner in PORTALS:
            result = self.listing(owner)
            self.assertFalse(result['more'])
            self.assertEqual([row['name'] for row in result['rows']], ['Contact ' + owner])
            self.assertEqual(set(result['rows'][0]),
                             {'id', 'created', 'name', 'phone', 'organization', 'message', 'status'})

    def test_guessed_foreign_ids_match_missing_and_cannot_change_status(self):
        for owner, other in ((HOST, IP_HOST), (IP_HOST, HOST)):
            self.assertEqual(self.submit(owner, 'Private').status, 201)
            inquiry_id = self.listing(owner)['rows'][0]['id']
            missing = self.update(other, 99999)
            denied = self.update(other, inquiry_id, host=owner, site_host=owner)
            self.assertEqual((missing.status, denied.status), (400, 400))
            self.assertEqual(denied.read(), missing.read())
            self.assertEqual(self.listing(owner)['rows'][0]['status'], 'new')
            self.assertEqual(self.update(owner, inquiry_id).status, 200)
            self.assertEqual(self.listing(owner)['rows'][0]['status'], 'closed')

    def test_unscoped_legacy_row_remains_private_and_intact(self):
        with closing(server.connect()) as db:
            legacy = db.execute("INSERT INTO inquiries(created,name,phone) VALUES (1,'Legacy','02100000000')")
            inquiry_id = legacy.lastrowid
            db.commit()
        server.init()
        for host in PORTALS:
            self.assertEqual(self.listing(host), {'rows': [], 'more': False})
            self.assertEqual(self.update(host, inquiry_id).status, 400)
        with closing(server.connect()) as db:
            row = db.execute('SELECT name,status FROM inquiries WHERE id=?', (inquiry_id,)).fetchone()
            self.assertEqual(tuple(row), ('Legacy', 'new'))

    def test_interleaved_pages_and_more_are_local(self):
        for n in range(21):
            address = f'192.0.2.{n + 1}'
            self.assertEqual(self.submit(HOST, f'Domain {n}', address).status, 201)
            if n < 20:
                self.assertEqual(self.submit(IP_HOST, f'IP {n}', address).status, 201)
        for host, prefix, count in ((HOST, 'Domain', 21), (IP_HOST, 'IP', 20)):
            expected = [f'{prefix} {i}' for i in reversed(range(count))]
            for page in (1, 2):
                result = self.listing(host, page)
                self.assertEqual(result['more'], page * 20 < count)
                self.assertEqual([row['name'] for row in result['rows']],
                                 expected[(page - 1) * 20:page * 20])

    def test_wrong_session_origin_and_ambiguous_headers_rejected(self):
        self.assertEqual(self.submit(HOST, 'Private').status, 201)
        inquiry_id = self.listing(HOST)['rows'][0]['id']
        body = json.dumps({'id': inquiry_id, 'status': 'closed'}).encode()
        for headers in ({'cookie': SESSIONS[IP_HOST]}, {'origin': 'https://' + IP_HOST},
                        {'host': HOST + '\r\nHost: ' + IP_HOST},
                        {'origin': ORIGIN + '\r\nOrigin: https://' + IP_HOST}):
            options = {'cookie': SESSIONS[HOST], **headers}
            reply = self.request('/site/status', method='POST', body=body, **options)
            self.assertEqual(reply.status, 403)
        self.assertEqual(self.request(cookie=SESSIONS[IP_HOST]).status, 403)
        self.assertEqual(self.listing(HOST)['rows'][0]['status'], 'new')

    def test_host_binding_failure_rolls_back_contact_and_rate_limit(self):
        db = server.connect()
        db.set_authorizer(lambda action, table, *_: sqlite3.SQLITE_DENY
                          if action == sqlite3.SQLITE_INSERT and table == 'inquiry_hosts'
                          else sqlite3.SQLITE_OK)
        with patch.object(server, 'connect', return_value=db):
            self.assertEqual(self.submit(HOST, 'Private').status, 503)
        with closing(server.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM inquiries').fetchone()[0], 0)
            self.assertEqual(db.execute('SELECT count(*) FROM limits').fetchone()[0], 0)


class SessionRelayTest(SiteTestCase):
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
