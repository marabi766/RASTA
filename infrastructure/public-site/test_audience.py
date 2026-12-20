"""Public-site requests through the real portal session adapter on an isolated Unix socket."""
import json
import os
from pathlib import Path
from select import select
from subprocess import Popen, PIPE
from tempfile import TemporaryDirectory
from unittest.mock import patch

import server
from test_server import HOST, SiteTestCase, portal


class AudienceIntegrationTest(SiteTestCase):
    def setUp(self):
        super().setUp()
        site = Path(__file__).resolve().parent
        web = site.parents[1] / 'apps' / 'web'
        directory = self.enterContext(TemporaryDirectory(dir=site))
        # Relative paths stay within AF_UNIX's length limit even in a deep checkout.
        sock = Path(directory) / 'check.sock'
        self.enterContext(patch.object(server, 'AUDIENCE_SOCKET', os.path.relpath(sock)))
        adapter = self.enterContext(Popen(
            ['node', site / 'audience-fixture.cjs', os.path.relpath(sock, web)],
            cwd=web, env={'PATH': os.environ['PATH']}, stdout=PIPE, text=True,
        ))
        self.addCleanup(adapter.terminate)
        self.assertTrue(select([adapter.stdout], [], [], 15)[0], 'Adapter startup timed out')
        ready = adapter.stdout.readline()
        self.assertTrue(ready, 'Adapter exited before listening')
        self.cookies = json.loads(ready)
        # Simulate the portal's /platform response, independently of the adapter directory gate.
        def platform():
            cookie = self.client.request.call_args.kwargs['headers']['Cookie']
            return portal(status=200 if cookie == self.cookies['admin'] else 403)

        self.client.getresponse.side_effect = platform

    def api(self, visitor, route, data=None):
        return self.request('/site/' + route, cookie=self.cookies[visitor], host=HOST,
                            method='GET' if data is None else 'POST',
                            body=b'' if data is None else json.dumps(data).encode())

    def test_adapter_starts_and_limits_directory_to_admin(self):
        driver = self.cookies['driver']
        admin = self.cookies['admin']
        self.assertEqual(server.membership(driver),
                         {'id': 'driver', 'org': 'ORG-ONE', 'roles': ['DRIVER']})
        for cookie in ('', self.cookies['expired'], admin + '; ' + driver, admin + 'invalid'):
            self.assertEqual(server.membership(cookie), {})
            self.assertEqual(server.membership(cookie, directory=True), {})
        self.assertEqual(server.membership(driver, directory=True), {})
        self.assertEqual(self.api('driver', 'audiences').status, 403)
        directory = json.load(self.api('admin', 'audiences'))
        self.assertEqual(directory['organizations'], [{'id': 'ORG-ONE', 'name': 'یک'}])

    def test_same_person_switching_organizations_must_reload_before_submitting(self):
        saved = self.api('admin', 'manage-forms', {
            'title': 'بازخورد', 'published': True, 'access': {'mode': 'public'},
            'fields': [{'key': 'note', 'type': 'text', 'label': 'نظر', 'required': True}],
        })
        self.assertEqual(saved.status, 200)
        form, = json.load(self.api('driver', 'mine'))['forms']
        data = dict(formId=form['id'], nonce=form['nonce'], answers={'note': 'پاسخ اول'})
        first = self.api('driver', 'mine', data)
        self.assertEqual(first.status, 201)
        reference = json.load(first)['reference']
        retry = self.api('driver', 'mine', data)
        self.assertEqual(retry.status, 200)
        self.assertEqual(json.load(retry)['reference'], reference)

        self.assertEqual(server.membership(self.cookies['switched'])['org'], 'ORG-TWO')
        stale = self.api('switched', 'mine', data)
        self.assertEqual(stale.status, 409)
        self.assertEqual(json.load(stale)['code'], 'STALE_FORM')
        inbox = json.load(self.api('switched', 'mine'))
        self.assertEqual(inbox['requests'], [])
        self.assertEqual(json.load(self.api('admin', 'summary'))['answers'], 1)

        fresh = dict(data, nonce=inbox['forms'][0]['nonce'], answers={'note': 'پاسخ دوم'})
        self.assertEqual(self.api('switched', 'mine', fresh).status, 201)
        for visitor, expected in [('driver', data), ('switched', fresh)]:
            receipt, = json.load(self.api(visitor, 'mine'))['requests']
            self.assertEqual(receipt['answers'], expected['answers'])

    def test_restricted_form_rechecks_active_membership_before_accepting_answer(self):
        audience = self.api('admin', 'audiences', {'name': 'رانندگان', 'orgs': ['ORG-ONE']})
        self.assertEqual(audience.status, 200)
        saved = self.api('admin', 'manage-forms', {
            'title': 'بازخورد', 'published': True,
            'fields': [{'key': 'note', 'type': 'text', 'label': 'نظر', 'required': True}],
            'access': {'mode': 'restricted', 'roles': ['DRIVER'], 'groups': [json.load(audience)['id']]},
        })
        self.assertEqual(saved.status, 200)
        form_id = json.load(saved)['id']
        answer = {'formId': form_id, 'answers': {'note': 'آزمایشی'}, 'roles': ['DRIVER']}
        for visitor in ('other', 'operator', 'expired'):
            with self.subTest(visitor=visitor):
                self.assertEqual(json.load(self.api(visitor, 'forms'))['forms'], [])
                self.assertEqual(self.api(visitor, 'answers', answer).status, 404)
        for visitor, status in (('revoked', 404), ('driver', 201)):
            with self.subTest(visitor=visitor):
                form, = json.load(self.api(visitor, 'forms'))['forms']
                self.assertEqual(form['id'], form_id)
                self.assertTrue(form['restricted'])
                self.assertNotIn('access', form)
                self.assertEqual(self.api(visitor, 'answers', dict(answer, nonce=form['nonce'])).status, status)
        self.assertEqual(json.load(self.api('admin', 'summary'))['answers'], 1)
