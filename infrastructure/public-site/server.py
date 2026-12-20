"""Public Rasta site. Access through the local TLS reverse proxy only."""
from contextlib import closing
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import os
import sqlite3
import time
from urllib.parse import urlsplit, parse_qs

ROOT = Path(__file__).parent
DB = '/var/lib/rasta-public/site.sqlite3'
HOSTS = {'iranrasta.com': 3200}
if os.getenv('RASTA_IP_HOST'):
    HOSTS[os.environ['RASTA_IP_HOST']] = 3201
FILES = {'/': 'index.html', '/site/': 'index.html', '/site/manage': 'admin.html',
         **{'/site/'+f: f for f in ('style.css','app.js','font.woff2','scene.svg','admin.css','admin.js')}}
MIME = {'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8',
        '.js':'text/javascript; charset=utf-8','.woff2':'font/woff2','.svg':'image/svg+xml'}
DEFAULT = {'headline':'','description':'','about':''}
STATES = ('new','following','closed')
PAGE_SIZE = 20
DIGITS = str.maketrans('۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩يك','01234567890123456789یک')
# Match one host-only portal cookie per field. Expires contains a comma, so
# splitting on commas would corrupt deletions. Reject folded or combined fields.
SESSION_UPDATE = re.compile(
    r'rasta_session=[A-Za-z0-9_-]*'
    r'(?:; *(?i:Path=/|Max-Age=-?[0-9]+|Secure|HttpOnly|SameSite=(?:Strict|Lax|None)'
    r'|Expires=[a-z]{3}, [0-9]{2} [a-z]{3} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT))*',
    re.ASCII,
)


def connect():
    db = sqlite3.connect(DB)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys = ON')
    return db


def init():
    with closing(connect()) as db:
        db.executescript("""
        CREATE TABLE IF NOT EXISTS inquiries(id INTEGER PRIMARY KEY, created INTEGER NOT NULL,
          name TEXT NOT NULL, phone TEXT NOT NULL, organization TEXT, message TEXT,
          status TEXT NOT NULL DEFAULT 'new');
        -- No binding for legacy inquiries. Never infer ownership from contact data.
        CREATE TABLE IF NOT EXISTS inquiry_hosts(
          inquiry_id INTEGER PRIMARY KEY REFERENCES inquiries(id) ON DELETE CASCADE,
          host TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS inquiries_by_host ON inquiry_hosts(host, inquiry_id DESC);
        CREATE TABLE IF NOT EXISTS content(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS limits(address TEXT,stamp INTEGER);
        CREATE INDEX IF NOT EXISTS latest ON limits(stamp);
        """)


def clean(data,key,size):
    value = data.get(key,'')
    if not isinstance(value,str):
        raise ValueError
    value = re.sub(r'[\x00-\x09\x0b-\x1f\u202a-\u202e\u2066-\u2069]','',value).strip()
    if len(value)>size:
        raise ValueError
    value.encode()
    return value


class Site(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def is_admin(self, host):
        match = re.search(r'(?:^|; *)rasta_session=([^;\s]+)', self.headers.get('Cookie', ''))
        if not match:
            return False
        with closing(HTTPConnection('127.0.0.1', HOSTS[host], timeout=10)) as client:
            client.request('GET','/platform',headers={'Host':host,'X-Forwarded-Host':host,
                'X-Forwarded-Proto':'https','X-Forwarded-Port':'443','Accept':'text/html',
                'Cookie':'rasta_session='+match[1]})
            response = client.getresponse()
            # Middleware may have spent the refresh token before the page
            # redirects, denies access, or fails while streaming its body.
            self.session_updates = [
                field for field in response.headers.get_all('Set-Cookie', [])
                if SESSION_UPDATE.fullmatch(field)
            ]
            if response.status != 200 or response.headers.get_content_type() != 'text/html':
                return False
            page = response.read(4_000_001).decode()
            return (len(page) < 4_000_000 and 'NEXT_HTTP_ERROR_FALLBACK;404' not in page
                    and 'NEXT_REDIRECT' not in page and 'data-workspace-page-header' in page
                    and bool(re.search(r'<h1\b[^>]*>مدیریت سامانه</h1>',page)))

    def send(self,data,code=200,mime='application/json; charset=utf-8'):
        if not isinstance(data,bytes):
            data=json.dumps(data,ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type',mime)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','no-store')
        for field in self.session_updates:
            self.send_header('Set-Cookie', field)
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Content-Security-Policy',"default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'")
        self.send_header('Referrer-Policy','same-origin')
        self.end_headers()
        if self.command!='HEAD':
            self.wfile.write(data)

    def error(self,code,msg):
        self.send({'error':msg},code)

    def handle_site(self):
        self.session_updates = []
        try:
            self.dispatch()
        except (ValueError,TypeError):
            self.error(400,'اطلاعات واردشده را بررسی کنید.')
        except (sqlite3.Error,OSError,HTTPException):
            self.error(503,'سرویس در دسترس نیست. کمی بعد دوباره تلاش کنید.')

    do_HEAD=do_GET=do_POST=handle_site

    def dispatch(self):
        host=self.headers.get('Host')
        path=urlsplit(self.path).path
        write=self.command=='POST'
        if (host not in HOSTS or self.headers.get_all('Host') != [host]
                or (write and self.headers.get_all('Origin') != ['https://' + host])):
            return self.error(403,'مبدأ نامعتبر است.')
        if path in ('/site/manage','/site/requests','/site/status') or (write and path=='/site/content'):
            if not self.is_admin(host):
                if path=='/site/manage':
                    return self.send(('<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/site/admin.css"><title>ورود مدیر</title><main><h1>مدیریت وب‌سایت رستا</h1><p>برای دسترسی به این صفحه با حساب مدیر سامانه وارد شوید.</p><a href="/login">ورود به پنل</a> · <a href="/site/">صفحهٔ اصلی</a></main></html>').encode(),403,MIME['.html'])
                return self.error(403,'دسترسی مدیر سامانه لازم است.')
        if not write and path in FILES:
            file=ROOT/FILES[path]
            return self.send(file.read_bytes(),200,MIME[file.suffix])
        if write:
            length=int(self.headers.get('Content-Length','0'))
            if not 0<length<=24576 or self.headers.get_content_type()!='application/json':
                return self.error(400,'قالب درخواست نامعتبر است.')
            data=json.loads(self.rfile.read(length))
            if not isinstance(data,dict):
                raise ValueError
        with closing(connect()) as db:
            if path=='/site/content':
                if write:
                    value={k:clean(data,k,n) for k,n in zip(DEFAULT,(100,320,1600))}
                    db.execute('INSERT OR REPLACE INTO content VALUES (1,?)',(json.dumps(value),))
                    db.commit()
                row=db.execute('SELECT data FROM content WHERE id=1').fetchone()
                return self.send(json.loads(row[0]) if row else DEFAULT)
            if path=='/site/contact' and write:
                if data.get('website'):
                    raise ValueError
                name=clean(data,'name',100).translate(DIGITS)
                org=clean(data,'organization',150).translate(DIGITS)
                msg=clean(data,'message',2000).translate(DIGITS)
                phone=re.sub(r'[\s()\-]','',clean(data,'phone',32).translate(DIGITS))
                phone=re.sub(r'^(?:\+98|0098)','0',phone)
                if len(name)<2 or not re.fullmatch('0[1-9][0-9]{9}',phone):
                    return self.error(400,'نام و شماره تماس ۱۱ رقمی را بررسی کنید.')
                now=int(time.time())
                addr=self.headers.get('X-Real-IP',self.client_address[0])
                db.execute('DELETE FROM limits WHERE stamp<?',(now-900,))
                if db.execute('SELECT count(*) FROM limits WHERE address=?',(addr,)).fetchone()[0]>=5:
                    return self.error(429,'تعداد درخواست‌ها زیاد است. ۱۵ دقیقه دیگر تلاش کنید.')
                db.execute('INSERT INTO limits VALUES (?,?)',(addr,now))
                inquiry = db.execute(
                    'INSERT INTO inquiries(created,name,phone,organization,message) VALUES (?,?,?,?,?)',
                    (now, name, phone, org, msg))
                db.execute('INSERT INTO inquiry_hosts(inquiry_id,host) VALUES (?,?)',
                           (inquiry.lastrowid, host))
                db.commit()
                return self.send({'ok':True},201)
            if path=='/site/requests' and not write:
                page=max(1,min(1000000,int(parse_qs(urlsplit(self.path).query).get('page',['1'])[0])))
                rows = db.execute("""
                    SELECT i.id, i.created, i.name, i.phone, i.organization, i.message, i.status
                    FROM inquiry_hosts h JOIN inquiries i ON i.id = h.inquiry_id
                    WHERE h.host = ? ORDER BY h.inquiry_id DESC LIMIT ? OFFSET ?
                    """, (host, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE)).fetchall()
                return self.send({'rows': [dict(r) for r in rows[:PAGE_SIZE]], 'more': len(rows) > PAGE_SIZE})
            if path=='/site/status' and write:
                if type(data.get('id'))!=int or not 0<data['id']<2**63 or data.get('status') not in STATES:
                    raise ValueError
                updated = db.execute("""
                    UPDATE inquiries SET status = ? WHERE id = ? AND EXISTS (
                        SELECT 1 FROM inquiry_hosts WHERE inquiry_id = inquiries.id AND host = ?
                    )
                    """, (data['status'], data['id'], host))
                if updated.rowcount != 1:
                    raise ValueError
                db.commit()
                return self.send({'ok':True})
        self.error(404,'صفحه پیدا نشد.')


if __name__=='__main__':
    init()
    ThreadingHTTPServer(('127.0.0.1',3288),Site).serve_forever()
