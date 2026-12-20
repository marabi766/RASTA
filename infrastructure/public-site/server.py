"""Public Rasta site. Access through the local TLS reverse proxy only."""
from contextlib import closing
from datetime import date
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import os
import socket
import secrets,sys
import sqlite3
import base64
import hashlib
import hmac
import subprocess
import tempfile
import threading
import time
from urllib.parse import urlsplit, parse_qs

ROOT = Path(__file__).parent
# One threaded server. A restart invalidates open forms and requires a fresh listing.
FORM_SIGNING_KEY = secrets.token_bytes(32)
FORM_NONCE_BYTES = 15  # 20 URL-safe characters plus 43 for the SHA-256 tag.
FORM_NONCE_PATTERN = re.compile(r'([A-Za-z0-9_-]{20})[A-Za-z0-9_-]{43}')
DB = '/var/lib/rasta-public/site.sqlite3'
HOSTS = {'iranrasta.com': 3200}
if os.getenv('RASTA_IP_HOST'):
    HOSTS[os.environ['RASTA_IP_HOST']] = 3201
FILES = {'/': 'index.html', '/site/': 'index.html', '/admin': 'admin.html',
         **{'/site/'+f: f for f in ('style.css','app.js','font.woff2','scene.svg','admin.css','admin.js','desk.css','desk.js','builder.js','builder.css','stories.js','stories.css','parts.svg','group.svg','quote.svg','fleet.svg')}}
FILES.update({'/site/'+f:f for f in ('library.js','library.css','editorial.js','editorial.css','theme.js','theme.css','media.js','media.css','finish.css','guide-links.js','guide-links.css','insights.js','insights.css','studio.js','studio.css','hub.js','hub.css')})
MIME = {'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8',
        '.js':'text/javascript; charset=utf-8','.woff2':'font/woff2','.svg':'image/svg+xml'}
DEFAULT = {'headline':'','description':'','about':''}
STATES = ('new','following','closed')
CONTACT_KEY = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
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
        # Keep legacy unscoped groups private until an owner is assigned.
        columns = {r[1] for r in db.execute('PRAGMA table_info(audiences)')}
        if columns and 'host' not in columns:
            db.execute("ALTER TABLE audiences ADD COLUMN host TEXT NOT NULL DEFAULT ''")
            db.commit()
        if columns and 'members' not in columns:
            db.execute("ALTER TABLE audiences ADD COLUMN members TEXT NOT NULL DEFAULT '[]'")
        db.executescript("""
        CREATE TABLE IF NOT EXISTS personal_codes(person TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS personal_receipts(submission INTEGER PRIMARY KEY,person TEXT NOT NULL,org TEXT NOT NULL,
            scope TEXT NOT NULL,reference TEXT NOT NULL UNIQUE,nonce TEXT NOT NULL,UNIQUE(person,org,scope,nonce));
        CREATE INDEX IF NOT EXISTS receipt_history ON personal_receipts(person,org,scope,submission);
        CREATE TABLE IF NOT EXISTS audiences(id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL,name TEXT NOT NULL, orgs TEXT NOT NULL, members TEXT NOT NULL DEFAULT '[]', UNIQUE(host,name));
        CREATE TABLE IF NOT EXISTS inquiries(id INTEGER PRIMARY KEY, created INTEGER NOT NULL,
          name TEXT NOT NULL, phone TEXT NOT NULL, organization TEXT, message TEXT,
          status TEXT NOT NULL DEFAULT 'new');
        -- No binding for legacy inquiries. Never infer ownership from contact data.
        CREATE TABLE IF NOT EXISTS inquiry_hosts(
          inquiry_id INTEGER PRIMARY KEY REFERENCES inquiries(id) ON DELETE CASCADE,
          host TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS inquiries_by_host ON inquiry_hosts(host, inquiry_id DESC);
        CREATE TABLE IF NOT EXISTS contact_keys(
          host TEXT NOT NULL, key_hash BLOB NOT NULL,
          inquiry_id INTEGER NOT NULL UNIQUE REFERENCES inquiry_hosts(inquiry_id) ON DELETE CASCADE,
          PRIMARY KEY(host, key_hash));
        CREATE TABLE IF NOT EXISTS home_studio(scope TEXT PRIMARY KEY,revision INTEGER NOT NULL,draft TEXT);
        CREATE TABLE IF NOT EXISTS home_history(id INTEGER PRIMARY KEY AUTOINCREMENT,scope TEXT NOT NULL,created INTEGER NOT NULL,data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS home_history_scope ON home_history(scope,id);
        CREATE TABLE IF NOT EXISTS content(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS limits(address TEXT,stamp INTEGER);
        CREATE TABLE IF NOT EXISTS documents(
          id INTEGER PRIMARY KEY, kind TEXT NOT NULL, published INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS submissions(
          id INTEGER PRIMARY KEY, form_id INTEGER NOT NULL REFERENCES documents(id),
          created INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'new', form TEXT NOT NULL, answers TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS by_form ON submissions(form_id,id);
        CREATE TRIGGER IF NOT EXISTS fixed_submission BEFORE UPDATE OF id, form_id, created, form, answers
          ON submissions BEGIN SELECT RAISE(ABORT,'submission is immutable'); END;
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



CMS_PATHS = {
    '/site/forms': 'forms', '/site/manage-forms': 'forms',
    '/site/articles': 'articles', '/site/manage-articles': 'articles',
}
ADMIN_PATHS = {
    '/site/studio',
    '/site/upload',
    '/site/audiences','/site/summary','/admin', '/site/requests', '/site/status', '/site/manage-forms',
    '/site/manage-articles', '/site/answer-status',
}
CHOICES = ('select', 'radio', 'checkbox')
TYPES = ('text', 'textarea', 'tel', 'email', 'number', 'date') + CHOICES
IMAGES = ('road', 'parts', 'group', 'quote', 'fleet')


MEDIA_NAME = re.compile(r'/site/media/([a-f0-9]{64}\.webp)')
UPLOAD_LOCK = threading.Lock()
MAX_IMAGE = 3 * 1024**2


def media_directory(host):
    return Path(DB).parent / 'media' / hashlib.sha256(host.encode()).hexdigest()


def stored_media(host, path):
    match = MEDIA_NAME.fullmatch(path) if isinstance(path, str) else None
    if match:
        file = media_directory(host) / match[1]
        if file.is_file():
            return file
    return None


def save_media(host, data):
    value = data.get('data')
    prefix = re.match(r'data:image/(png|jpeg|webp);base64,',value) if isinstance(value,str) else None
    if not prefix:
        raise ValueError
    raw = base64.b64decode(value[prefix.end():],validate=True)
    if not 0 < len(raw) <= MAX_IMAGE:
        raise ValueError
    try:
        result = subprocess.run(['/usr/bin/python3','-IB',str(ROOT/'convert_media.py'),prefix[1]],
                                input=raw,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                                cwd='/',env={},timeout=9)
    except subprocess.TimeoutExpired as err:
        raise ValueError from err
    image = result.stdout
    if result.returncode or not image.startswith(b'RIFF') or image[8:12]!=b'WEBP' or len(image)>MAX_IMAGE:
        raise ValueError
    directory = media_directory(host)
    directory.mkdir(parents=True,exist_ok=True,mode=0o700)
    name = hashlib.sha256(image).hexdigest()+'.webp'
    if not (directory/name).exists():
        with tempfile.NamedTemporaryFile(dir=directory,delete=False) as tmp:
            try:
                tmp.write(image)
                tmp.flush()
                os.replace(tmp.name,directory/name)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
    return '/site/media/'+name


def identifier(value):
    if type(value) is not int or not 0 < value < 2**63:
        raise ValueError
    return value


def required(obj, key, size):
    result = clean(obj, key, size)
    if not result:
        raise ValueError
    return result


def document_key(host, kind):
    # Only use a validated host and a server-defined kind. Unbound legacy
    # documents must never make their responses visible on either portal.
    return f'{host}/{kind}'


ROLES = dict(SYSTEM_ADMIN="مدیر سامانه", UNION_ADMIN="مدیر اتحادیه", ORGANIZATION_ADMIN="مدیر سازمان",
             FLEET_MANAGER="مدیر ناوگان", DRIVER="راننده", OPERATOR="متصدی عملیات", PROCUREMENT_USER="کاربر تدارکات",
             SUPPLIER="تأمین‌کننده", WORKSHOP="تعمیرگاه", CONTRACTOR="پیمانکار", AUDITOR="حسابرس")


AUDIENCE_SOCKET = '/run/rasta-audience/check.sock'


class MembershipConnection(HTTPConnection):
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(AUDIENCE_SOCKET)


def membership(cookie,directory=False):
    found=re.findall(r'(?:^|; *)rasta_session=([^;\s]+)',cookie)
    if len(found)!=1:
        return {}
    try:
        with closing(MembershipConnection('localhost',timeout=12 if directory else 6)) as client:
            client.request('GET','/directory' if directory else '/check',headers={'Cookie':found[0]})
            return json.loads(client.getresponse().read(2000000))
    except (OSError,ValueError,HTTPException):
        return {}


def policy(data,db,host):
    acl=data.get('access')
    if not isinstance(acl,dict) or acl.get('mode') not in ('public','restricted'):
        raise ValueError
    groups=acl.get('groups',[])
    roles=acl.get('roles',[])
    if not isinstance(groups,list) or not isinstance(roles,list) or len(groups)>200 or len(roles)>len(ROLES):
        raise ValueError
    if any(not isinstance(r,str) or r not in ROLES for r in roles):
        raise ValueError
    if any(not db.execute('SELECT 1 FROM audiences WHERE id=? AND host=?',(identifier(i),host)).fetchone() for i in groups):
        raise ValueError
    if bool(roles or groups)!=(acl['mode']=='restricted'):
        raise ValueError
    return dict(mode=acl['mode'],groups=sorted(set(groups)),roles=sorted(set(roles)))


def member_code(db,who,*,create):
    record=db.execute('SELECT code FROM personal_codes WHERE person=?',(who['id'],)).fetchone()
    if not record and create:
        code='R-'+''.join(secrets.choice('ABCDEFGHJKLMNPQRSTUVWXYZ23456789') for _ in range(12))
        db.execute('INSERT OR IGNORE INTO personal_codes VALUES (?,?)',(who['id'],code))
        db.commit()
        record=db.execute('SELECT code FROM personal_codes WHERE person=?',(who['id'],)).fetchone()
    return record['code'] if record else None


def direct_members(db,data):
    members=data.get('members',[])
    if not isinstance(members,list) or len(members)>500:
        raise ValueError
    selected={}
    for m in members:
        if not isinstance(m,dict):raise ValueError
        code=required(m,'code',14).upper()
        if not db.execute('SELECT 1 FROM personal_codes WHERE code=?',(code,)).fetchone():
            raise ValueError
        selected[code]=clean(m,'label',80)
    return [dict(code=k,label=v) for k,v in selected.items()]


def matches_group(db,who,rows):
    for group in rows:
        if who.get('org') and who['org'] in json.loads(group['orgs']):return True
        if who.get('code') and any(who['code']==m['code'] for m in json.loads(group['members'])):return True
    return False


def signed_nonce(host, who, form, random_part):
    # Include the complete published definition before removing its private ACL.
    context = json.dumps([host, who['id'], who.get('org') or '', form, random_part],
                         sort_keys=True, separators=(',', ':')).encode()
    tag = hmac.digest(FORM_SIGNING_KEY, context, 'sha256')
    return random_part + base64.urlsafe_b64encode(tag).decode('ascii').rstrip('=')


def listed_form(host, who, form):
    if who.get('id'):
        form['nonce'] = signed_nonce(host, who, form, secrets.token_urlsafe(FORM_NONCE_BYTES))
    form['restricted'] = form.pop('access', {}).get('mode') == 'restricted'
    return form


def valid_nonce(host, who, form, nonce):
    match = FORM_NONCE_PATTERN.fullmatch(nonce) if isinstance(nonce, str) else None
    if not who.get('id') or not match:
        return False
    expected = signed_nonce(host, who, form, match.group(1))
    return hmac.compare_digest(nonce, expected)


def own_history(db,who,scope):
    rows=db.execute("""SELECT s.*,o.reference FROM personal_receipts o JOIN submissions s ON s.id=o.submission
                       WHERE o.person=? AND o.org=? AND o.scope=? ORDER BY s.id DESC""",
                    (who['id'],who.get('org') or '',scope))
    out=[]
    for row in rows:
        doc=json.loads(row['form'])
        out.append(dict(id=row['id'],formId=row['form_id'],title=doc['title'],reference=row['reference'],
                        created=row['created'],status=row['status'],fields=doc['fields'],answers=json.loads(row['answers'])))
    return out



def permits(form,who,db,host):
    acl=form.get('access',{'mode':'public'})
    if acl['mode']=='public':
        return True
    if not who.get('id') or acl['mode']!='restricted':
        return False
    roles=acl['roles']
    groups=acl['groups']
    if roles and not set(roles).intersection(who.get('roles',[])):
        return False
    if not groups:
        return bool(roles)
    return matches_group(db,who,db.execute('SELECT orgs,members FROM audiences WHERE host=? AND id IN ('+','.join('?'*len(groups))+')',[host,*groups]))


def cms_document(host, kind, data):
    obj = {'title': required(data, 'title', 160), 'published': data.get('published')}
    if type(obj['published']) is not bool:
        raise ValueError
    if kind == 'articles':
        image = data.get('image', 'road')
        if image not in IMAGES and not stored_media(host, image):
            raise ValueError
        return dict(obj, image=image, body=required(data, 'body', 20000))

    fields = data.get('fields')
    if not isinstance(fields, list) or not 1 <= len(fields) <= 40:
        raise ValueError
    seen = {'__proto__', 'constructor', 'prototype'}
    schema = []
    for field in fields:
        if not isinstance(field, dict):
            raise ValueError
        key = required(field, 'key', 64)
        typ = field.get('type')
        needed = field.get('required')
        if not re.fullmatch('[A-Za-z0-9_-]+', key) or key in seen or typ not in TYPES or type(needed) is not bool:
            raise ValueError
        seen.add(key)
        choices = []
        if typ in CHOICES:
            options = field.get('options')
            if not isinstance(options, list) or not 1 <= len(options) <= 60:
                raise ValueError
            choices = [required({'value': option}, 'value', 140) for option in options]
            if len(set(choices)) != len(choices):
                raise ValueError
        schema.append({'key': key, 'label': required(field, 'label', 160), 'type': typ,
                       'required': needed, 'options': choices})
    return dict(obj, group=clean(data,'group',100), description=clean(data,'description',1500), fields=schema)


def validate_answers(form, values):
    if not isinstance(values,dict) or set(values).difference(f['key'] for f in form['fields']):
        raise ValueError
    answers = {}
    for field in form['fields']:
        key, typ = field['key'], field['type']
        if typ == 'checkbox':
            value = values.get(key, [])
            if not isinstance(value,list) or len(value)>len(field['options']):
                raise ValueError
            if any(v not in field['options'] for v in value) or len(set(value))!=len(value):
                raise ValueError
        else:
            value = clean(values,key,4000 if typ=='textarea' else 512)
            if value and typ in CHOICES and value not in field['options']:
                raise ValueError
            if value and typ == 'email' and not re.fullmatch(r'[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+',value):
                raise ValueError
            if value and typ in ('tel','number','date'):
                value = value.translate(DIGITS)
                if typ == 'number' and not re.fullmatch(r'[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)', value):
                    raise ValueError
                if typ == 'tel':
                    value = re.sub(r'[\s()\-]','',value)
                    if not re.fullmatch(r'\+?[0-9]{7,15}',value):
                        raise ValueError
                if typ == 'date' and date.fromisoformat(value).isoformat()!=value:
                    raise ValueError
        if field['required'] and not value:
            raise ValueError
        answers[key] = value
    if not any(answers.values()):
        raise ValueError
    return answers


def allow_submission(db, address, now):
    db.execute('DELETE FROM limits WHERE stamp<?',(now-900,))
    if db.execute('SELECT count(*) FROM limits WHERE address=?',(address,)).fetchone()[0] >= 5:
        return False
    db.execute('INSERT INTO limits VALUES (?,?)',(address,now))
    return True


def record_contact(db, host, key, address, contact):
    # Serialize even the first lookup. Replays must work at the shared limit.
    digest = hashlib.sha256(key.encode('ascii')).digest()
    with db:
        db.execute('BEGIN IMMEDIATE')
        previous = db.execute("""
            SELECT i.name, i.phone, i.organization, i.message FROM contact_keys k
            JOIN inquiry_hosts h ON h.inquiry_id=k.inquiry_id AND h.host=k.host
            JOIN inquiries i ON i.id=h.inquiry_id
            WHERE k.host=? AND k.key_hash=?
            """, (host, digest)).fetchone()
        if previous is not None:
            return 201 if tuple(previous) == contact else 409
        now = int(time.time())
        if not allow_submission(db, address, now):
            return 429
        inquiry = db.execute(
            'INSERT INTO inquiries(created,name,phone,organization,message) VALUES (?,?,?,?,?)',
            (now, *contact))
        db.execute('INSERT INTO inquiry_hosts(inquiry_id,host) VALUES (?,?)',
                   (inquiry.lastrowid, host))
        db.execute('INSERT INTO contact_keys(host,key_hash,inquiry_id) VALUES (?,?,?)',
                   (host, digest, inquiry.lastrowid))
        return 201


def read_home(db,scope):
    row=db.execute('SELECT data FROM documents WHERE kind=?',(scope,)).fetchone()
    return json.loads(row[0]) if row else DEFAULT


def store_home(db,scope,value):
    if not db.execute('UPDATE documents SET data=? WHERE kind=?',(value,scope)).rowcount:
        db.execute('INSERT INTO documents(kind,published,data) VALUES (?,1,?)',(scope,value))


def home_studio(handler,db,scope,body,legacy=False):
    # Serialize writers and read state and history from one consistent snapshot.
    db.execute('BEGIN IMMEDIATE' if body is not None else 'BEGIN')
    current=read_home(db,scope)
    row=db.execute('SELECT revision,draft FROM home_studio WHERE scope=?',(scope,)).fetchone()
    revision,draft=(row[0],row[1]) if row else (0,None)
    if body is not None:
        if not legacy and (type(body.get('revision')) is not int or body['revision']!=revision):
            db.rollback()
            return handler.error(409,'نسخهٔ تازه‌تری ذخیره شده است. متن خود را نگه دارید و صفحه را دوباره باز کنید.')
        action='publish' if legacy else body.get('action')
        if action not in ('draft','publish','discard'):
            raise ValueError
        if action=='discard':
            draft=None
        else:
            content=body if legacy else body.get('content')
            if not isinstance(content,dict) or (not legacy and set(content)!=set(DEFAULT)):
                raise ValueError
            value={k:clean(content,k,n) for k,n in zip(DEFAULT,(100,320,1600))}
            encoded=json.dumps(value,ensure_ascii=False)
            if action=='draft':
                draft=encoded
            else:
                if current!=value:
                    db.execute('INSERT INTO home_history(scope,created,data) VALUES (?,?,?)',
                               (scope,int(time.time()),json.dumps(current,ensure_ascii=False)))
                    db.execute('DELETE FROM home_history WHERE scope=? AND id NOT IN (SELECT id FROM home_history WHERE scope=? ORDER BY id DESC LIMIT 30)',(scope,scope))
                    store_home(db,scope,encoded)
                    current=value
                if not legacy:
                    draft=None
        revision+=1
        db.execute('INSERT OR REPLACE INTO home_studio(scope,revision,draft) VALUES (?,?,?)',(scope,revision,draft))
    history=[dict(id=r[0],created=r[1],content=json.loads(r[2])) for r in db.execute(
        'SELECT id,created,data FROM home_history WHERE scope=? ORDER BY id DESC LIMIT 30',(scope,))]
    db.commit()
    if legacy:
        return handler.send(current)
    return handler.send(dict(revision=revision,published=current,draft=json.loads(draft) if draft else None,history=history))



class Site(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    cms = None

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
        except (ValueError,TypeError,RecursionError):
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
        if path=='/site/callback' and not write:return self.cms.callback(self,host)
        if path=='/site/logout' and write:return self.cms.logout(self)
        if path=='/site/denied':
            return self.send('<!doctype html><html dir="rtl" lang="fa"><meta charset="utf-8"><link rel="stylesheet" href="/site/admin.css"><title>مدیریت محتوا</title><main><h1>ورود به مدیریت محتوا امکان‌پذیر نشد</h1><p>لطفاً با حساب مجاز مدیریت محتوا وارد شوید.</p><a href="/admin">ورود دوباره</a> · <a href="/site/">صفحهٔ اصلی</a></main></html>'.encode(),403,MIME['.html'])
        if path in ADMIN_PATHS or (write and path=='/site/content') or (not write and path=='/site/answers'):
            manager=self.cms.current(self,host)
            if not manager:
                if path=='/admin' and not write:return self.cms.start(self,host)
                return self.error(403,'ورود به مدیریت محتوا الزامی است.')
        if not write and path.startswith('/site/media/'):
            media = stored_media(host, path)
            if not media:
                return self.error(404,'تصویر پیدا نشد.')
            return self.send(media.read_bytes(),200,'image/webp')
        if write and path=='/site/upload':
            if not UPLOAD_LOCK.acquire(blocking=False):
                return self.error(429,'بارگذاری دیگری در جریان است. کمی بعد دوباره تلاش کنید.')
            try:
                length=int(self.headers.get('Content-Length','0'))
                if not 0 < length <= 4*1024**2+128 or self.headers.get_content_type()!='application/json':
                    return self.error(400,'تصویر باید حداکثر ۳ مگابایت باشد.')
                data=json.loads(self.rfile.read(length))
                if not isinstance(data,dict):
                    raise ValueError
                return self.send({'ok':True,'image':save_media(host, data)})
            except ValueError:
                return self.error(400,'تصویر ثابت JPG، PNG یا WebP تا ۳ مگابایت و ۸ مگاپیکسل انتخاب کنید.')
            finally:
                UPLOAD_LOCK.release()
        if not write and path in FILES:
            file=ROOT/FILES[path]
            return self.send(file.read_bytes(),200,MIME[file.suffix])
        if write:
            length=int(self.headers.get('Content-Length','0'))
            if not 0<length<=(131072 if path in CMS_PATHS or path in ('/site/answers','/site/mine') else 24576) or self.headers.get_content_type()!='application/json':
                return self.error(400,'قالب درخواست نامعتبر است.')
            data=json.loads(self.rfile.read(length))
            if not isinstance(data,dict):
                raise ValueError
        cookie=self.headers.get('Cookie','')
        who=membership(cookie) if (path in ('/site/forms','/site/mine') or (write and path=='/site/answers')) else {}
        with closing(connect()) as db:
            scope=host
            if who.get('id'):
                who['code'] = member_code(db, who, create=not write)
            if path=='/site/mine':
                if not who.get('id'):return self.error(401,'لطفاً دوباره وارد سامانه شوید.')
                if not write:
                    docs=[]
                    for row in db.execute("SELECT id,data FROM documents WHERE kind=? AND published=1 ORDER BY id DESC",(document_key(host,'forms'),)):
                        f=dict(json.loads(row['data']),id=row['id'])
                        if permits(f,who,db,host):
                            docs.append(listed_form(host, who, f))
                    return self.send(dict(memberCode=who['code'],forms=docs,requests=own_history(db,who,scope)))
            if path=='/site/audiences':
                orgs=self.cms.organizations(manager)
                if write:
                    name=required(data,'name',100)
                    selected=data.get('orgs')
                    try:members=direct_members(db,data)
                    except ValueError:return self.error(400,'کد عضویت یا مشخصات عضو معتبر نیست.')
                    if not isinstance(selected,list) or (not selected and not members) or not set(selected).issubset({i['id'] for i in orgs}):
                        raise ValueError
                    value=json.dumps(sorted(set(selected)))
                    try:
                        if data.get('id') is None:
                            key=db.execute('INSERT INTO audiences(host,name,orgs,members) VALUES (?,?,?,?)',(host,name,value,json.dumps(members))).lastrowid
                        else:
                            key=identifier(data['id'])
                            if not db.execute('UPDATE audiences SET name=?,orgs=?,members=? WHERE id=? AND host=?',(name,value,json.dumps(members),key,host)).rowcount:
                                raise ValueError
                        db.commit()
                    except sqlite3.IntegrityError:
                        return self.error(409,'نام گروه تکراری است.')
                    return self.send({'id':key,'ok':True})
                return self.send({'roles':ROLES,'organizations':orgs,'groups':[dict(id=r['id'],name=r['name'],orgs=json.loads(r['orgs']),members=json.loads(r['members'])) for r in db.execute('SELECT * FROM audiences WHERE host=? ORDER BY name',(host,))]})
            forms = document_key(host, 'forms')
            if path=='/site/summary' and not write:
                counts = db.execute("""
                    SELECT
                      (SELECT COUNT(*) FROM documents WHERE kind=? AND published=1) AS forms,
                      (SELECT COUNT(*) FROM documents WHERE kind=? AND published=1) AS articles,
                      (SELECT COUNT(*) FROM inquiries i JOIN inquiry_hosts h ON h.inquiry_id=i.id
                       WHERE h.host=? AND i.status='new') AS contacts,
                      (SELECT COUNT(*) FROM submissions s JOIN documents d ON d.id=s.form_id
                       WHERE d.kind=? AND s.status='new') AS answers
                    """, (forms, document_key(host, 'articles'), host, forms)).fetchone()
                return self.send(dict(counts))
            if path in CMS_PATHS:
                kind = CMS_PATHS[path]
                scoped_kind = document_key(host, kind)
                management = path in ADMIN_PATHS
                if not write:
                    rows = db.execute('SELECT id,data FROM documents WHERE kind=? AND (? OR published=1) ORDER BY id DESC',
                                      (scoped_kind,management))
                    docs=[dict(json.loads(r['data']),id=r['id']) for r in rows]
                    if not management and kind=='forms':
                        docs=[listed_form(host, who, f) for f in docs if permits(f,who,db,host)]
                        return self.send({kind:docs,**({'signedIn':True} if who.get('id') else {})})
                    return self.send({kind:docs})
                if not management:
                    return self.error(405,'روش درخواست مجاز نیست.')
                doc = cms_document(host,kind,data)
                if kind=='forms':
                    doc['access']=policy(data,db,host)
                saved = json.dumps(doc, ensure_ascii=False)
                key = data.get('id')
                if key is None:
                    key = db.execute('INSERT INTO documents(kind,published,data) VALUES (?,?,?)',
                                     (scoped_kind,doc['published'],saved)).lastrowid
                elif not db.execute('UPDATE documents SET published=?,data=? WHERE id=? AND kind=?',
                                    (doc['published'],saved,identifier(key),scoped_kind)).rowcount:
                    return self.error(404,'این مورد پیدا نشد.')
                db.commit()
                return self.send({'ok':True,'id':key})
            if path in ('/site/mine','/site/answers') and write:
                if data.get('website'):
                    raise ValueError
                form_id = identifier(data.get('formId'))
                db.execute('BEGIN IMMEDIATE')
                row = db.execute("SELECT data FROM documents WHERE kind=? AND id=? AND published=1",
                                 (forms,form_id)).fetchone()
                if not row:
                    return self.error(404,'فرم مورد نظر در دسترس نیست.')
                form = dict(json.loads(row['data']),id=form_id)
                if not permits(form,who,db,host):
                    return self.error(404,'فرم مورد نظر در دسترس نیست.')
                nonce = data.get('nonce')
                if (who.get('id') or 'nonce' in data) and not valid_nonce(host, who, form, nonce):
                    return self.send(dict(code='STALE_FORM', error='فرم معتبر نیست. صفحه را دوباره بارگذاری کنید.'), 409)
                answers = validate_answers(form,data.get('answers'))
                if who.get('id'):
                    receipt=db.execute('SELECT o.reference,s.form_id,s.answers FROM personal_receipts o JOIN submissions s ON s.id=o.submission WHERE o.person=? AND o.org=? AND o.scope=? AND o.nonce=?',(who['id'],who.get('org') or '',scope,nonce)).fetchone()
                    if receipt:
                        if receipt['form_id']!=form_id or json.loads(receipt['answers'])!=answers:
                            return self.error(409,'شناسهٔ ارسال با پاسخ مطابقت ندارد.')
                        return self.send(dict(ok=True,reference=receipt['reference']))
                now = int(time.time())
                if not allow_submission(db,self.headers.get('X-Real-IP',self.client_address[0]),now):
                    return self.error(429,'تعداد درخواست‌ها زیاد است. ۱۵ دقیقه دیگر تلاش کنید.')
                result=db.execute('INSERT INTO submissions(form_id,created,form,answers) VALUES (?,?,?,?)',
                           (form_id,now,json.dumps(form,ensure_ascii=False),json.dumps(answers,ensure_ascii=False)))
                ref=None
                if who.get('id'):
                    ref='RF-'+secrets.token_hex(6).upper()
                    db.execute('INSERT INTO personal_receipts VALUES(?,?,?,?,?,?)',(result.lastrowid,who['id'],who.get('org') or '',scope,ref,nonce))
                db.commit()
                return self.send({'ok':True,'reference':ref},201)
            if path=='/site/answers' and not write:
                query = parse_qs(urlsplit(self.path).query)
                page = max(1,min(1000000,int(query.get('page',['1'])[0])))
                form_id = identifier(int(query['formId'][0])) if 'formId' in query else None
                rows = db.execute("""
                    SELECT s.id,s.created,s.status,s.form,s.answers,(SELECT reference FROM personal_receipts WHERE submission=s.id) AS reference
                    FROM submissions s JOIN documents d ON d.id=s.form_id
                    WHERE d.kind=? AND (? IS NULL OR s.form_id=?)
                    ORDER BY s.id DESC LIMIT ? OFFSET ?
                    """, (forms, form_id, form_id, PAGE_SIZE + 1, (page-1)*PAGE_SIZE)).fetchall()
                return self.send({'rows':[dict(r,form=json.loads(r['form']),answers=json.loads(r['answers']))
                                          for r in rows[:PAGE_SIZE]],'more':len(rows)>PAGE_SIZE})
            if path=='/site/answer-status' and write:
                key = identifier(data.get('id'))
                if data.get('status') not in STATES:
                    raise ValueError
                updated = db.execute("""
                    UPDATE submissions SET status=? WHERE id=? AND EXISTS (
                        SELECT 1 FROM documents WHERE id=submissions.form_id AND kind=?
                    )
                    """, (data['status'], key, forms))
                if updated.rowcount != 1:
                    return self.error(404,'پاسخ پیدا نشد.')
                db.commit()
                return self.send({'ok':True})
            if path in ('/site/content','/site/studio'):
                home_scope=document_key(host,'homepage')
                if path=='/site/content' and not write:
                    return self.send(read_home(db,home_scope))
                return home_studio(self,db,home_scope,data if write else None,legacy=path=='/site/content')
            if path=='/site/contact' and write:
                keys = self.headers.get_all('Idempotency-Key', [])
                if len(keys) != 1 or not CONTACT_KEY.fullmatch(keys[0]) or data.get('website'):
                    raise ValueError
                name=clean(data,'name',100).translate(DIGITS)
                org=clean(data,'organization',150).translate(DIGITS)
                msg=clean(data,'message',2000).translate(DIGITS)
                phone=re.sub(r'[\s()\-]','',clean(data,'phone',32).translate(DIGITS))
                phone=re.sub(r'^(?:\+98|0098)','0',phone)
                if len(name)<2 or not re.fullmatch('0[1-9][0-9]{9}',phone):
                    return self.error(400,'نام و شماره تماس ۱۱ رقمی را بررسی کنید.')
                addr=self.headers.get('X-Real-IP',self.client_address[0])
                status = record_contact(db, host, keys[0], addr, (name, phone, org, msg))
                if status == 409:
                    return self.error(409,'درخواست قبلی با اطلاعات دیگری ثبت شده است.')
                if status == 429:
                    return self.error(429,'تعداد درخواست‌ها زیاد است. ۱۵ دقیقه دیگر تلاش کنید.')
                return self.send({'ok':True},status)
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
    sys.path.insert(0,str(ROOT))
    import cms_auth
    Site.cms=cms_auth
    init()
    ThreadingHTTPServer(('127.0.0.1',3288),Site).serve_forever()
