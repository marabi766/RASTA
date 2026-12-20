"""Publish only active organization IDs and display names to the local CMS."""
import grp, json, os, subprocess, tempfile
from pathlib import Path
target=Path('/run/rasta-cms-directory')
target.mkdir(exist_ok=True,mode=0o750)
group=grp.getgrnam('rasta-audience').gr_gid
os.chown(target,0,group)
sql="""BEGIN READ ONLY;
SELECT coalesce(json_agg(json_build_object('id',id,'name',name) ORDER BY name),'[]')
FROM public.organization WHERE deleted_at IS NULL AND status='ACTIVE';
COMMIT;"""
raw=subprocess.check_output(['docker','exec','-i','rasta-postgres','sh','-c',
    'exec psql -X -U "$POSTGRES_USER" -d rasta_organization -Atq -v ON_ERROR_STOP=1'],input=sql.encode(),timeout=20)
assert isinstance(json.loads(raw),list)
with tempfile.NamedTemporaryFile(dir=target,delete=False) as f:
    f.write(raw)
    os.fchown(f.fileno(),0,group)
    os.fchmod(f.fileno(),0o640)
os.replace(f.name,target/'names.json')
