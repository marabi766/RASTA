"""Confidential server-side storage of the CMS login, independent of the portal."""
import base64, hashlib, json, secrets, threading, time
from urllib.parse import parse_qs, urlencode, urlsplit
from http.cookies import SimpleCookie
from http.client import HTTPConnection
from contextlib import closing
import jwt

CLIENT='rasta-content'
ISSUER='https://iranrasta.com/realms/rasta'
OIDC='/realms/rasta/protocol/openid-connect/'
LOGIN='__Host-rasta_content'
STATE='__Host-rasta_attempt'
sessions={}
lock=threading.RLock()


def cookie(handler,name):
    jar=SimpleCookie()
    jar.load(handler.headers.get('Cookie',''))
    return jar[name].value if name in jar else ''


def redirect(h,target,entries):
    h.send_response(303)
    h.send_header('Location',target)
    for name,value,seconds in entries:
        h.send_header('Set-Cookie',f'{name}={value}; Path=/; Max-Age={seconds}; HttpOnly; Secure; SameSite=Lax')
    h.send_header('Referrer-Policy','no-referrer')
    h.send_header('Cache-Control','no-store')
    h.send_header('Content-Length','0')
    h.end_headers()


def provider(path,params=None):
    with closing(HTTPConnection('127.0.0.1',8080,timeout=8)) as c:
        headers={'Host':'iranrasta.com','X-Forwarded-Proto':'https','X-Forwarded-Host':'iranrasta.com','X-Forwarded-Port':'443'}
        if params:
            headers['Content-Type']='application/x-www-form-urlencoded'
        c.request('POST' if params else 'GET',OIDC+path,urlencode(params) if params else None,headers)
        r=c.getresponse()
        if r.status not in (200,204):
            raise ValueError('OIDC request rejected')
        return json.loads(r.read() or '{}')


def validate(tokens,nonce=None):
    keys=provider('certs')['keys']
    def verify(raw,identity):
        header=jwt.get_unverified_header(raw)
        key=next(k for k in keys if k['kid']==header['kid'] and k['use']=='sig')
        return jwt.decode(raw,jwt.PyJWK.from_dict(key).key,algorithms=['RS256'],issuer=ISSUER,
                          audience=CLIENT if identity else None,options={'verify_aud':identity,'require':['sub','exp','iat','iss']})
    access=verify(tokens['access_token'],False)
    if access['azp']!=CLIENT or 'CONTENT_MANAGER' not in access.get('resource_access',{}).get(CLIENT,{}).get('roles',[]):
        raise PermissionError()
    if nonce:
        user=verify(tokens['id_token'],True)
        if user['sub']!=access['sub'] or user['nonce']!=nonce:
            raise ValueError()
    return access


def start(h,host):
    sid=secrets.token_urlsafe(32)
    nonce=secrets.token_urlsafe(32)
    verifier=secrets.token_urlsafe(48)
    state=secrets.token_urlsafe(32)
    with lock:
        now=time.time()
        for k in list(sessions):
            if sessions[k]['until']<now:
                sessions.pop(k)
        if len(sessions)>4096:
            return h.error(429,'لطفاً کمی بعد دوباره تلاش کنید.')
        sessions.pop(cookie(h,STATE),None)
        sessions[sid]=dict(host=host,until=now+480,nonce=nonce,verifier=verifier,state=state)
    params=dict(client_id=CLIENT,redirect_uri='https://'+host+'/site/callback',response_type='code',scope='openid',
                nonce=nonce,state=state,code_challenge_method='S256',prompt='login',ui_locales='fa',
                code_challenge=base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('='))
    return redirect(h,OIDC+'auth?'+urlencode(params),[(STATE,sid,480)])


def callback(h,host):
    query=parse_qs(urlsplit(h.path).query)
    with lock:
        attempt=sessions.get(cookie(h,STATE))
        if not attempt or attempt['host']!=host or attempt['until']<time.time() or not attempt.get('state') or query.get('state')!=[attempt['state']]:
            return h.error(403,'درخواست ورود معتبر نیست.')
        sessions.pop(cookie(h,STATE))
    try:
        tokens=provider('token',dict(grant_type='authorization_code',code=query['code'][0],client_id=CLIENT,
                        redirect_uri='https://'+host+'/site/callback',code_verifier=attempt['verifier']))
        claims=validate(tokens,attempt['nonce'])
    except Exception as e:
        print('CMS callback',type(e).__name__,flush=True)
        return redirect(h,'/site/denied',[(STATE,'',0)])
    sid=secrets.token_urlsafe(36)
    with lock:
        sessions.pop(cookie(h,LOGIN),None)
        sessions[sid]=dict(host=host,until=time.time()+28800,sub=claims['sub'],tokens=tokens,exp=claims['exp'],mutex=threading.Lock())
    return redirect(h,'/admin',[(STATE,'',0),(LOGIN,sid,28800)])


def current(h,host):
    sid=cookie(h,LOGIN)
    with lock:
        rec=sessions.get(sid)
    if not rec or not rec.get('sub') or rec['host']!=host or rec['until']<=time.time():
        return None
    with rec['mutex']:
        if rec['exp']<=time.time()+25:
            try:
                renewed=provider('token',dict(grant_type='refresh_token',client_id=CLIENT,refresh_token=rec['tokens']['refresh_token']))
                claims=validate(renewed)
                if claims['sub']!=rec['sub']:raise ValueError()
                rec.update(tokens=renewed,exp=claims['exp'])
            except Exception:
                with lock:sessions.pop(sid,None)
                return None
        with lock:
            return rec['tokens']['access_token'] if sessions.get(sid) is rec else None


def logout(h):
    with lock:
        rec=sessions.pop(cookie(h,LOGIN),None)
    if rec and rec.get('tokens'):
        try:provider('revoke',dict(client_id=CLIENT,token=rec['tokens']['refresh_token'],token_type_hint='refresh_token'))
        except Exception:pass
    return redirect(h,'/site/',[(LOGIN,'',0)])


def organizations(token):
    from pathlib import Path
    directory=Path('/run/rasta-cms-directory/names.json')
    try:
        if time.time()-directory.stat().st_mtime < 900:
            return json.loads(directory.read_bytes())
    except (OSError,ValueError):
        pass
    cursor=''
    out={}
    for _ in range(60):
        with closing(HTTPConnection('127.0.0.1',3000,timeout=6)) as c:
            c.request('GET','/v1/organizations?limit=100'+('&'+urlencode(dict(cursor=cursor)) if cursor else ''),headers={'Authorization':'Bearer '+token})
            r=c.getresponse()
            if r.status!=200:
                print('CMS directory',r.status,flush=True)
                return []
            result=json.load(r)
        for it in result['items']:out[it['id']]=dict(id=it['id'],name=it['name'])
        after=result.get('nextCursor')
        if not after or cursor==after:break
        cursor=after
    return list(out.values())
