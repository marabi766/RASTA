"""Exercise the public-site handler and browser cookie jar without network access."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPResponse, RemoteDisconnected
from http.cookiejar import CookieJar
from io import BytesIO
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest
from unittest.mock import patch
from urllib.request import Request
from uuid import uuid4

import server
import re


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


class LegacyPortalFixture:
    # Preserve the old relay regression cases without accepting portal cookies in production.
    @staticmethod
    def current(self, host):
        sessions = [item.strip() for header in self.headers.get_all('Cookie', [])
                    for item in header.split(';') if item.strip().startswith('rasta_session=')]
        if len(sessions) != 1 or not re.fullmatch(r'rasta_session=[A-Za-z0-9_-]+', sessions[0]):
            return False
        with closing(server.HTTPConnection('127.0.0.1', server.HOSTS[host], timeout=10)) as client:
            client.request('GET','/platform',headers={'Host':host,'X-Forwarded-Host':host,
                'X-Forwarded-Proto':'https','X-Forwarded-Port':'443','Accept':'text/html',
                'Cookie':sessions[0]})
            response = client.getresponse()
            # Middleware may have spent the refresh token before the page
            # redirects, denies access, or fails while streaming its body.
            self.session_updates = [
                field for field in response.headers.get_all('Set-Cookie', [])
                if server.SESSION_UPDATE.fullmatch(field)
            ]
            if response.status != 200 or response.headers.get_content_type() != 'text/html':
                return False
            body = response.read(4_000_000)
            if len(body) >= 4_000_000 or response.length:
                return False
            page = body.decode()
            return sessions[0] if ('NEXT_HTTP_ERROR_FALLBACK;' not in page
                    and 'NEXT_REDIRECT' not in page and ('data-workspace-page-header' in page or 'href="/platform/organizations"' in page)
                    and bool(re.search(r'<h1\b[^>]*>مدیریت سامانه</h1>',page))) else None


    @staticmethod
    def organizations(manager):
        return server.membership(manager, True).get('items', [])

    @staticmethod
    def start(handler,host):
        return handler.error(403,'denied')


class SiteTestCase(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory(dir=server.ROOT)
        self.addCleanup(directory.cleanup)
        self.enterContext(patch.object(server, 'DB', str(Path(directory.name) / 'test.db')))
        self.enterContext(patch.object(server, 'AUDIENCE_SOCKET', str(Path(directory.name) / 'unused.sock')))
        self.enterContext(patch.dict(server.HOSTS, PORTALS, clear=True))
        self.connection = self.enterContext(patch.object(server, 'HTTPConnection'))
        self.client = self.connection.return_value
        self.enterContext(patch.object(server.Site,"cms",LegacyPortalFixture))
        server.init()

    def request(self, path='/site/requests', cookie='rasta_session=spent', method='GET',
                origin=ORIGIN, host=HOST, body=b'', address='127.0.0.1', keys=()):
        headers = ''.join(f'Idempotency-Key: {key}\r\n' for key in keys)
        wire = Wire((f'{method} {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\n'
                     f'{headers}Cookie: {cookie}\r\nContent-Type: application/json\r\n'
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

    def submit(self, site, name, address='127.0.0.1', key=None, phone='02100000000', **extra):
        body = json.dumps(dict(name=name, phone=phone, **extra)).encode()
        return self.request('/site/contact', method='POST', host=site, cookie='',
                            origin='https://' + site, body=body, address=address, keys=[key or uuid4()])

    def assert_contact_counts(self, count):
        with closing(server.connect()) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM inquiries').fetchone()[0], count)
            self.assertEqual(db.execute('SELECT count(*) FROM contact_keys').fetchone()[0], count)
            self.assertEqual(db.execute('SELECT count(*) FROM limits').fetchone()[0], count)

    def test_concurrent_replays_charge_once_and_fresh_intent_succeeds(self):
        key = uuid4()
        barrier = Barrier(2, timeout=5)
        connect = server.connect

        def simultaneous_connection():
            db = connect()
            barrier.wait()
            return db

        with patch.object(server, 'connect', simultaneous_connection), ThreadPoolExecutor(2) as pool:
            requests = [pool.submit(self.submit, HOST, 'Test', key=key) for _ in range(2)]
            for request in requests:
                reply = request.result()
                self.assertEqual((reply.status, json.load(reply)), (201, {'ok': True}))
        self.assert_contact_counts(1)
        self.assertEqual(self.submit(HOST, 'Test').status, 201)
        self.assert_contact_counts(2)

    def test_lost_reply_retries_at_limit_after_restart_and_status_change(self):
        key = uuid4()
        with patch.object(Wire, 'sendall', return_value=None):
            with self.assertRaises(RemoteDisconnected):
                self.submit(HOST, 'Test', key=key, phone='+98 21-00000000')
        self.assert_contact_counts(1)
        self.enterContext(patch.object(server.Site,"cms",LegacyPortalFixture))
        server.init()
        self.assertEqual(self.update(HOST, self.listing(HOST)['rows'][0]['id']).status, 200)
        for _ in range(4):
            self.assertEqual(self.submit(HOST, 'Other').status, 201)
        self.assertEqual(self.submit(HOST, 'Test').status, 429)
        reply = self.submit(HOST, ' Test ', key=key, phone='۰۲۱۰۰۰۰۰۰۰۰')
        self.assertEqual((reply.status, json.load(reply)), (201, {'ok': True}))
        self.assert_contact_counts(5)

    def test_contact_key_scoped_to_validated_host_and_all_stored_fields(self):
        key = uuid4()
        self.assertEqual(self.submit(HOST, 'Private', key=key, host=IP_HOST).status, 201)
        for change in (dict(name='Changed'), dict(phone='02100000001'),
                       dict(organization='Other'), dict(message='Other')):
            reply = self.submit(HOST, key=key, **{'name': 'Private', **change})
            self.assertEqual(reply.status, 409)
            self.assertNotIn('Private', json.load(reply)['error'])
        self.assert_contact_counts(1)
        self.assertEqual(self.submit(IP_HOST, 'Second', key=key, host=HOST).status, 201)
        self.assertEqual([r['name'] for r in self.listing(IP_HOST)['rows']], ['Second'])
        self.assertEqual([r['name'] for r in self.listing(HOST)['rows']], ['Private'])
        self.assert_contact_counts(2)

    def test_replay_still_checks_origin_key_and_input(self):
        key = uuid4()
        body = json.dumps(dict(name='Test', phone='02100000000')).encode()
        for keys in ([], [''], ['invalid'], [key, key]):
            self.assertEqual(self.request('/site/contact', method='POST', body=body, keys=keys).status, 400)
        self.assertEqual(self.submit(HOST, 'Test', key=key).status, 201)
        self.assertEqual(self.request('/site/contact', method='POST', body=body, keys=[key],
                                      origin='https://' + IP_HOST).status, 403)
        self.assertEqual(self.submit(HOST, 'Test', key=key, website='bot').status, 400)
        self.assert_contact_counts(1)

    def listing(self, host, page=1):
        reply = self.request(f'/site/requests?page={page}', host=host,
                             origin='https://' + host, cookie=SESSIONS[host])
        self.assertEqual(reply.status, 200)
        return json.load(reply)

    def update(self, site, inquiry_id, **extra):
        body = json.dumps(dict(id=inquiry_id, status='closed', **extra)).encode()
        return self.request('/site/status', method='POST', host=site,
                            origin='https://' + site, cookie=SESSIONS[site], body=body)

    def api(self, host, route, data=None):
        return self.request('/site/' + route, host=host, origin='https://' + host,
                            cookie=SESSIONS[host], method='GET' if data is None else 'POST',
                            body=b'' if data is None else json.dumps(data).encode())

    def test_editor_is_private_and_draft_not_published(self):
        self.assertEqual(self.request('/site/studio',cookie='').status,403)
        self.assertEqual(self.request('/site/studio',cookie='',method='POST',body=b'{}').status,403)
        original=json.load(self.api(HOST,'content'))
        doc=dict(original,headline='پیش‌نویس ویژه')
        draft=dict(action='draft',content=doc,revision=0)
        state=json.load(self.api(HOST,'studio',draft))
        self.assertEqual(state['draft'],doc)
        self.assertEqual(json.load(self.api(HOST,'content')),original)
        self.assertIsNone(json.load(self.api(IP_HOST,'studio'))['draft'])
        self.assertEqual(self.api(HOST,'studio',dict(draft,action='publish')).status,409)
        self.assertEqual(self.api(HOST,'studio',dict(draft,revision=True)).status,409)
        self.assertEqual(self.api(HOST,'studio',dict(draft,revision=1,content={'headline':'partial'})).status,400)
        self.assertEqual(self.api(HOST,'studio',dict(draft,revision=1,content=dict(doc,headline='a'*101))).status,400)
        self.assertEqual(json.load(self.api(HOST,'studio'))['draft'],doc)
        self.assertEqual(self.request('/site/studio',cookie=SESSIONS[HOST],origin='https://untrusted.invalid',method='POST',body=json.dumps(draft).encode()).status,403)
        restored=json.load(self.api(HOST,'studio',dict(action='discard',revision=1)))
        self.assertIsNone(restored['draft'])
        self.assertEqual(restored['published'],original)

    def test_editor_publish_rollback_and_history_limit(self):
        original=json.load(self.api(HOST,'content'))
        for i in range(32):
            state=json.load(self.api(HOST,'studio',dict(action='publish',revision=i,content=dict(original,headline=str(i)))))
            self.assertEqual(state['revision'],i+1)
            self.assertEqual(state['published']['headline'],str(i))
            self.assertIsNone(state['draft'])
        self.assertEqual(len(state['history']),30)
        self.assertEqual(state['history'][0]['content']['headline'],'30')
        prev=state['history'][0]['content']
        self.assertEqual(json.load(self.api(HOST,'studio',dict(action='publish',revision=32,content=prev)))['published'],prev)
        self.assertEqual(json.load(self.api(HOST,'content')),prev)
        self.assertEqual(json.load(self.api(IP_HOST,'studio'))['history'],[])
        self.assertEqual(json.load(self.api(IP_HOST,'content')),original)
        self.assertEqual(self.api(HOST,'content',dict(original,headline='legacy')).status,200)
        self.assertEqual(self.api(HOST,'studio',dict(action='publish',revision=33,content=prev)).status,409)


    def publish_form(self, owner=HOST):
        form = {'access':{'mode':'public'},'title': 'Feedback', 'published': True, 'host': IP_HOST if owner == HOST else HOST,
                'fields': [{'key': 'note', 'type': 'text', 'label': 'Note', 'required': True}]}
        reply = self.api(owner, 'manage-forms', form)
        self.assertEqual(reply.status, 200)
        return dict(form, id=json.load(reply)['id'])

    def test_my_forms_direct_members_only_and_scoped_history(self):
        form = self.publish_form()
        member = dict(id='one',org='org',roles=['DRIVER'])
        with patch.object(server,'membership',return_value=member):
            code = json.load(self.api(HOST,'mine'))['memberCode']
        with patch.object(server,'membership',return_value={'items':[]}):
            group = json.load(self.api(HOST,'audiences',dict(name='Editors',orgs=[],members=[dict(code=code,label='')])) )
        form['access']=dict(mode='restricted',roles=[],groups=[group['id']])
        self.assertEqual(self.api(HOST,'manage-forms',form).status,200)
        with patch.object(server,'membership',return_value=member):
            visible, = json.load(self.api(HOST,'mine'))['forms']
            data = dict(formId=form['id'],answers={'note':'check'},nonce=visible['nonce'])
            ref=json.load(self.api(HOST,'mine',data))['reference']
            self.assertEqual(json.load(self.api(HOST,'mine',data))['reference'],ref)
            self.assertEqual(len(json.load(self.api(HOST,'mine'))['requests']),1)
            self.assertFalse(json.load(self.api(IP_HOST,'mine'))['requests'])
        with patch.object(server,'membership',return_value=dict(member,id='two')):
            mine=json.load(self.api(HOST,'mine'))
            self.assertFalse(mine['forms'] or mine['requests'])
            self.assertEqual(self.api(HOST,'mine',data).status,404)
        with patch.object(server,'membership',return_value=dict(member,org='other')):
            self.assertFalse(json.load(self.api(HOST,'mine'))['requests'])
        self.assertEqual(self.api(HOST,'mine').status,401)


    def test_signed_answers_reject_stale_context_before_first_insert_or_replay(self):
        form = self.publish_form()
        member = dict(id='one', org='org', roles=['DRIVER'])
        with patch.object(server, 'membership', return_value=member):
            visible, = json.load(self.api(HOST, 'forms'))['forms']
            definition, = json.load(self.api(HOST, 'manage-forms'))['forms']
            nonce = visible['nonce']
            data = dict(formId=form['id'], nonce=nonce, answers={'note': 'private'})
            other = self.publish_form()
            altered = ('A' if nonce[0] != 'A' else 'B') + nonce[1:]
            for invalid in [dict(formId=form['id'], answers=data['answers']),
                            dict(data, nonce=altered), dict(data, nonce=['invalid']),
                            dict(data, nonce=uuid4().hex), dict(data, formId=other['id'])]:
                self.assertEqual(self.api(HOST, 'answers', invalid).status, 409)
            self.assertTrue(server.valid_nonce(HOST, member, definition, nonce))
            self.assertFalse(server.valid_nonce(IP_HOST, member, definition, nonce))
        for visitor in [dict(member, id='two'), dict(member, org='other'), dict(member, org=None), {}]:
            with patch.object(server, 'membership', return_value=visitor):
                response = self.api(HOST, 'answers', data)
                self.assertEqual(response.status, 409)
                self.assertEqual(json.load(response)['code'], 'STALE_FORM')
        with closing(server.connect()) as db:
            self.assertIsNone(server.member_code(db, dict(id='two'), create=False))
        self.assertEqual(json.load(self.api(HOST, 'summary'))['answers'], 0)
        with patch.object(server, 'membership', return_value=member):
            self.assertEqual(self.api(HOST, 'answers', data).status, 201)
            changed = dict(data, answers={'note': 'different'})
            self.assertEqual(self.api(HOST, 'answers', changed).status, 409)
            form['title'] = 'Edited'
            self.assertEqual(self.api(HOST, 'manage-forms', form).status, 200)
            stale = self.api(HOST, 'answers', data)
            self.assertEqual(stale.status, 409)
            self.assertEqual(json.load(stale)['code'], 'STALE_FORM')
            self.assertEqual(json.load(self.api(HOST, 'summary'))['answers'], 1)

    def test_audience_is_checked_on_listing_and_again_on_submission(self):
        form = self.publish_form()
        reply = {'formId':form['id'], 'answers':{'note':'Feedback'}, 'roles':['DRIVER']}
        directory = {'items':[{'id':'one','name':'One'}, {'id':'two','name':'Two'}]}
        with patch.object(server,'membership',return_value=directory):
            key = json.load(self.api(HOST,'audiences',{'name':'Operators','orgs':['one']}))['id']
        acl = {'mode':'restricted','roles':['DRIVER'],'groups':[key]}
        form['access'] = acl
        self.assertEqual(self.api(HOST,'manage-forms',form).status,200)
        self.assertEqual(self.api(IP_HOST,'manage-forms',form).status,400)
        for visitor in ({}, {'id':'u','org':'two','roles':['DRIVER']},
                         {'id':'u','org':'one','roles':['FLEET_MANAGER']}):
            with patch.object(server,'membership',return_value=visitor):
                self.assertEqual(json.load(self.api(HOST,'forms'))['forms'],[])
                self.assertEqual(self.api(HOST,'answers',reply).status,404)
        good = {'id':'u','org':'one','roles':['DRIVER']}
        with patch.object(server,'membership',return_value=good):
            visible, = json.load(self.api(HOST,'forms'))['forms']
            self.assertNotIn('access',visible)
            reply['nonce'] = visible['nonce']
            self.assertEqual(self.api(HOST,'answers',reply).status,201)
        with patch.object(server,'membership',return_value=directory):
            self.assertEqual(self.api(HOST,'audiences',{'id':key,'name':'Operators','orgs':['two']}).status,200)
        with patch.object(server,'membership',return_value=good):
            self.assertEqual(self.api(HOST,'answers',reply).status,404)

    def test_empty_or_invalid_form_restrictions_fail_closed(self):
        form = self.publish_form()
        for acl in (None, {}, {'mode':'restricted'}, {'mode':'public','roles':['DRIVER']},
                    {'mode':'restricted','roles':['OTHER']}, {'mode':'restricted','groups':[999]}):
            self.assertEqual(self.api(HOST,'manage-forms',dict(form,access=acl)).status,400)

    def test_form_visibility_submission_review_and_withdrawal_are_host_bound(self):
        form = self.publish_form()
        answer = {'formId': form['id'], 'answers': {'note': 'Private'}}
        self.assertEqual(self.submit(HOST, 'Contact').status, 201)
        self.assertEqual(self.api(IP_HOST, 'answers', answer).status, 404)
        self.assertEqual(self.api(IP_HOST, 'manage-forms', dict(form, published=False)).status, 404)
        self.assertEqual(self.api(HOST, 'answers', answer).status, 201)
        self.assertEqual(json.load(self.api(HOST, 'summary')),
                         dict(forms=1, articles=0, contacts=1, answers=1))
        self.assertEqual(json.load(self.api(IP_HOST, 'summary')),
                         dict(forms=0, articles=0, contacts=0, answers=0))
        for route in ('forms', 'manage-forms'):
            self.assertEqual(json.load(self.api(IP_HOST, route)), {'forms': []})
        for route in ('answers', 'answers?formId=' + str(form['id'])):
            self.assertEqual(json.load(self.api(IP_HOST, route)), {'rows': [], 'more': False})
        row, = json.load(self.api(HOST, 'answers'))['rows']
        change = {'id': row['id'], 'status': 'closed', 'host': HOST}
        self.assertEqual(self.api(IP_HOST, 'answer-status', change).status, 404)
        self.assertEqual(self.api(HOST, 'manage-forms', dict(form, published=False)).status, 200)
        self.assertEqual(self.api(HOST, 'answers', answer).status, 404)
        self.assertEqual(json.load(self.api(HOST, 'forms')), {'forms': []})
        self.assertEqual(json.load(self.api(HOST, 'answers'))['rows'][0]['status'], 'new')
        self.assertEqual(self.api(HOST, 'answer-status', change).status, 200)
        self.assertEqual(json.load(self.api(HOST, 'summary'))['answers'], 0)

    def test_guessed_form_and_answer_ids_match_missing_in_both_directions(self):
        forms = {host: self.publish_form(host) for host in PORTALS}
        for host, form in forms.items():
            answer = dict(formId=form['id'], answers={'note': host}, host=form['host'])
            self.assertEqual(self.api(host, 'answers', answer).status, 201)
        self.enterContext(patch.object(server.Site,"cms",LegacyPortalFixture))
        server.init()
        missing = 99999
        for owner, other in ((HOST, IP_HOST), (IP_HOST, HOST)):
            form = forms[owner]
            for route in ('forms', 'manage-forms'):
                visible, = json.load(self.api(owner, route))['forms']
                self.assertEqual(visible['id'], form['id'])
                self.assertTrue(visible['published'])
            row, = json.load(self.api(owner, 'answers'))['rows']
            self.assertEqual(row['answers'], {'note': owner})
            self.assertEqual(row['form']['id'], form['id'])
            for key in (form['id'], missing):
                result = self.api(other, f'answers?formId={key}')
                self.assertEqual(json.load(result), {'rows': [], 'more': False})
            for route, field, payload in (
                ('manage-forms', 'id', dict(form, published=False)),
                ('answers', 'formId', dict(formId=form['id'], answers={'note': 'Foreign'})),
                ('answer-status', 'id', dict(id=row['id'], status='closed')),
            ):
                with self.subTest(owner=owner, route=route):
                    denied = self.api(other, route, dict(payload, host=owner))
                    absent = self.api(other, route, dict(payload, host=owner, **{field: missing}))
                    self.assertEqual((denied.status, absent.status), (404, 404))
                    self.assertEqual(denied.read(), absent.read())
            self.assertEqual(json.load(self.api(owner, 'summary')),
                             dict(forms=1, articles=0, contacts=0, answers=1))
            self.assertEqual(json.load(self.api(owner, 'answers'))['rows'], [row])
            self.assertEqual(row['status'], 'new')

    def test_unbound_form_and_responses_stay_private_on_both_hosts(self):
        with closing(server.connect()) as db:
            form = db.execute("INSERT INTO documents(kind,published,data) VALUES ('forms',1,'{}')")
            answer = db.execute(
                "INSERT INTO submissions(form_id,created,form,answers) VALUES (?,1,'{}','{}')",
                (form.lastrowid,))
            db.commit()
        for host in PORTALS:
            self.assertEqual(json.load(self.api(host, 'manage-forms')), {'forms': []})
            self.assertEqual(json.load(self.api(host, 'answers'))['rows'], [])
            change = dict(id=answer.lastrowid, status='closed')
            self.assertEqual(self.api(host, 'answer-status', change).status, 404)
            self.assertEqual(json.load(self.api(host, 'summary'))['answers'], 0)
        with closing(server.connect()) as db:
            row = db.execute('SELECT status FROM submissions WHERE id=?', (answer.lastrowid,)).fetchone()
            self.assertEqual(row['status'], 'new')

    def test_contacts_and_answers_each_consume_one_shared_slot(self):
        answer = {'formId': self.publish_form()['id'], 'answers': {'note': 'Example'}}
        for _ in range(2):
            self.assertEqual(self.submit(HOST, 'Contact').status, 201)
            self.assertEqual(self.api(HOST, 'answers', answer).status, 201)
        self.assertEqual(self.api(HOST, 'answers', answer).status, 201)
        self.assertEqual(self.submit(HOST, 'Contact').status, 429)
        self.assertEqual(self.api(HOST, 'answers', answer).status, 429)
        self.assertEqual(json.load(self.api(HOST, 'summary')),
                         dict(forms=1, articles=0, contacts=2, answers=3))

    def test_legacy_homepage_is_neither_served_nor_overwritten(self):
        legacy = json.dumps({'headline': 'Unassigned'})
        with closing(server.connect()) as db:
            db.execute('INSERT INTO content(id,data) VALUES (1,?)', (legacy,))
            db.commit()
        for host in PORTALS:
            self.assertEqual(json.load(self.api(host, 'content')), server.DEFAULT)
            self.assertEqual(self.api(host, 'content', {'headline': host}).status, 200)
        for host in PORTALS:
            self.assertEqual(json.load(self.api(host, 'content'))['headline'], host)
        with closing(server.connect()) as db:
            self.assertEqual(db.execute('SELECT data FROM content WHERE id=1').fetchone()[0], legacy)

    def test_homepage_articles_and_media_belong_to_one_host(self):
        for headline in ('First', 'Second'):
            self.assertEqual(self.api(HOST, 'content', {'headline': headline}).status, 200)
        self.assertEqual(json.load(self.api(HOST, 'content'))['headline'], 'Second')
        self.assertEqual(json.load(self.api(IP_HOST, 'content')), server.DEFAULT)
        directory = server.media_directory(HOST)
        directory.mkdir(parents=True)
        filename = 'a' * 64 + '.webp'
        (directory / filename).write_bytes(b'synthetic')
        image = 'media/' + filename
        self.assertEqual(self.api(HOST, image).read(), b'synthetic')
        self.assertEqual(self.api(IP_HOST, image).status, 404)
        draft = dict(title='Story', body='Text', published=False, image='/site/' + image)
        self.assertEqual(self.api(IP_HOST, 'manage-articles', draft).status, 400)
        key = json.load(self.api(HOST, 'manage-articles', draft))['id']
        self.assertEqual(json.load(self.api(HOST, 'articles')), {'articles': []})
        self.assertEqual(json.load(self.api(IP_HOST, 'manage-articles')), {'articles': []})
        story = dict(draft, id=key, published=True, image='road')
        self.assertEqual(self.api(IP_HOST, 'manage-articles', story).status, 404)
        self.assertEqual(self.api(HOST, 'manage-articles', story).status, 200)
        self.assertEqual(json.load(self.api(HOST, 'articles')), {'articles': [story]})
        self.assertEqual(json.load(self.api(IP_HOST, 'articles')), {'articles': []})
        self.assertEqual(json.load(self.api(IP_HOST, 'summary'))['articles'], 0)

    def test_only_validated_host_owns_contact_after_restart(self):
        for owner, other in ((HOST, IP_HOST), (IP_HOST, HOST)):
            reply = self.submit(owner, 'Contact ' + owner, host=other, site_host=other, organization=other)
            self.assertEqual(reply.status, 201)
        self.enterContext(patch.object(server.Site,"cms",LegacyPortalFixture))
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
        self.enterContext(patch.object(server.Site,"cms",LegacyPortalFixture))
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

    def test_binding_failure_rolls_back_contact_key_and_rate_limit(self):
        key = uuid4()
        for target in ('inquiry_hosts', 'contact_keys'):
            db = server.connect()
            db.set_authorizer(lambda action, table, *_: sqlite3.SQLITE_DENY
                              if action == sqlite3.SQLITE_INSERT and table == target
                              else sqlite3.SQLITE_OK)
            with patch.object(server, 'connect', return_value=db):
                self.assertEqual(self.submit(HOST, 'Private', key=key).status, 503)
            self.assert_contact_counts(0)
        self.assertEqual(self.submit(HOST, 'Private', key=key).status, 201)
        self.assert_contact_counts(1)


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
        request = Request(ORIGIN + '/admin')
        browser.extract_cookies(portal(ROTATED), request)
        self.assertEqual(len(browser), 1)
        self.client.getresponse.return_value = portal('other=private', ENDED, status=307)
        reply = self.request('/admin', cookie='rasta_session=rotated')
        self.assertEqual(reply.status, 403)
        self.assertEqual(reply.headers.get_all('Set-Cookie'), [ENDED])
        browser.extract_cookies(reply, request)
        self.assertEqual(len(browser), 0)

    def test_renewal_never_grants_access(self):
        for upstream in (portal(ROTATED, body=b'NEXT_REDIRECT' + ADMIN),
                         portal(ROTATED, body=b'NEXT_HTTP_ERROR_FALLBACK;403' + ADMIN),
                         portal(ROTATED, body=ADMIN.replace(b'data-workspace-page-header', b'')),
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
            ('HEAD', '/admin', b'', 200),
            ('GET', '/site/summary', b'', 200),
            ('POST', '/site/manage-forms', b'{}', 400),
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

    def test_incomplete_portal_body_denies_access(self):
        upstream = portal(ROTATED)
        upstream.length = len(ADMIN) + 1
        self.client.getresponse.return_value = upstream
        self.assertEqual(self.request('/site/answers').status, 403)

    def test_management_requires_single_session_and_same_origin_writes(self):
        for path in server.ADMIN_PATHS | {'/site/answers'}:
            self.assertEqual(self.request(path, cookie='').status, 403)
            self.assertEqual(self.request(path, cookie='rasta_session=a; rasta_session=b').status, 403)
            self.assertEqual(self.request(path, method='POST', origin='https://' + IP_HOST).status, 403)
        self.connection.assert_not_called()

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
