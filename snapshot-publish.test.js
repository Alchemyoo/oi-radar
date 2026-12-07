const {test} = require('node:test');
const a = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync, execFileSync} = require('node:child_process');
const helper = path.join(__dirname, 'tools/snapshot-publish.py');
const owned = ['multi-oi-snapshot.json', 'validation.json', 'meta-label-model.json'];
const zip = 'oi-radar-deploy.zip';
const builder = `import sys, zipfile
from pathlib import Path
root = Path(__file__).resolve().parent.parent
files = sorted([*root.glob('*.json'), root / 'index.html', root / 'DEPLOY.md'])
out = root / 'oi-radar-deploy.zip'
if '--verify-only' not in sys.argv:
    with zipfile.ZipFile(out, 'w') as z:
        for p in files:
            z.writestr(zipfile.ZipInfo(p.name, (2026, 1, 1, 0, 0, 0)), p.read_bytes())
with zipfile.ZipFile(out) as z:
    assert set(z.namelist()) == {p.name for p in files}
    assert all(z.read(p.name) == p.read_bytes() for p in files)
`;

function command(cwd, cmd, args, env) {
  return execFileSync(cmd, args, {cwd, env, encoding:'utf8', stdio:['ignore','pipe','pipe']}).trim();
}
function fixture(t, shallow=false) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-publish-test-'));
  t.after(() => fs.rmSync(temp, {recursive:true, force:true}));
  const env = {...process.env, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:path.join(temp,'no-config'),
    GIT_AUTHOR_NAME:'Fixture', GIT_AUTHOR_EMAIL:'fixture@example.invalid',
    GIT_COMMITTER_NAME:'Fixture', GIT_COMMITTER_EMAIL:'fixture@example.invalid'};
  const remote = path.join(temp,'remote.git'), writer = path.join(temp,'writer'), local = path.join(temp,'local');
  const git = (dir, ...args) => command(dir, 'git', args, env);
  git(temp, 'init', '--bare', remote);
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(temp, 'init', '-b', 'main', writer);
  fs.mkdirSync(path.join(writer,'tools'));
  fs.writeFileSync(path.join(writer,'tools/build_deploy_zip.py'), builder);
  for (const name of [...owned, 'oi-radar-live.json','cg-snapshot.json','cap-snapshot.json','gex-snapshot.json'])
    fs.writeFileSync(path.join(writer,name), JSON.stringify({value:'base'}));
  fs.writeFileSync(path.join(writer,'index.html'), 'base-source');
  fs.writeFileSync(path.join(writer,'DEPLOY.md'), 'base-deployment-notes');
  for (const name of ['v2-realtime.test.js','v3-credibility.test.js','v4-offline.test.js','other.test.js'])
    fs.writeFileSync(path.join(writer,name), '// fixture');
  command(writer, 'python3', ['tools/build_deploy_zip.py'], env);
  git(writer,'add','.'); git(writer,'commit','-m','base');
  git(writer,'remote','add','origin',remote); git(writer,'push','-u','origin','main');
  if(shallow) git(temp,'clone','--depth','1',require('node:url').pathToFileURL(remote).href,local);
  else git(temp,'clone',remote,local);
  const base = git(local,'rev-parse','HEAD');
  const control = path.join(temp,'control.json');
  fs.writeFileSync(control, JSON.stringify({mode:'normal',calls:0}));
  const gate = path.join(temp,'gate.js');
  fs.writeFileSync(gate, `const fs=require('fs'),path=require('path'),{execFileSync}=require('child_process');
const p=process.env.SNAPSHOT_TEST_CONTROL,c=JSON.parse(fs.readFileSync(p));c.calls++;
fs.writeFileSync(p,JSON.stringify(c));
if(c.mode==='fail')process.exit(1);
if((['race','raceCode','raceIndex'].includes(c.mode)&&c.calls===1)||c.mode==='raceAlways'){
 const w=process.env.SNAPSHOT_TEST_WRITER;
 if(c.mode==='raceCode')fs.writeFileSync(path.join(w,'offline-validator.py'),'# changed validator');
 if(c.mode==='raceIndex')fs.writeFileSync(path.join(w,'index.html'),'changed inline scorer');
 fs.writeFileSync(path.join(w,'oi-radar-live.json'),JSON.stringify({value:'race-'+c.calls}));
 fs.writeFileSync(path.join(w,'DEPLOY.md'),'raced-notes-'+c.calls);
 for(const args of [['add','.'],['commit','-m','collector race'],['push','origin','main']])
  execFileSync('git',args,{cwd:w,stdio:'pipe'});
}
`);
  const bin = path.join(temp,'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,'node'), `#!/bin/sh\nexec '${process.execPath}' '${gate}' "$@"\n`, {mode:0o755});
  const publish = (attempts=3, candidateOnly=false) => spawnSync('python3', [helper,'--attempts',String(attempts),...(candidateOnly?['--candidate-only']:[])], {
    cwd:local, encoding:'utf8', env:{...env, PATH:bin+':'+env.PATH,
      SNAPSHOT_TEST_CONTROL:control, SNAPSHOT_TEST_WRITER:writer}});
  const dirty = () => {
    for (const name of owned) fs.writeFileSync(path.join(local,name),JSON.stringify({value:'generated'}));
    // The stale runner ZIP and staged/unstaged state must not be touched.
    fs.writeFileSync(path.join(local,zip),'stale-runner-zip');
    git(local,'add','validation.json');
  };
  const advance = (name, value) => {
    fs.mkdirSync(path.dirname(path.join(writer,name)),{recursive:true});
    fs.writeFileSync(path.join(writer,name),value);
    git(writer,'add',name); git(writer,'commit','-m','concurrent writer'); git(writer,'push','origin','main');
  };
  const head = () => git(remote,'rev-parse','main');
  const read = name => git(remote,'show','main:'+name);
  const mode = value => fs.writeFileSync(control,JSON.stringify({mode:value,calls:0}));
  const calls = () => JSON.parse(fs.readFileSync(control)).calls;
  const checkZip = () => {
    const data = execFileSync('git',['show','main:'+zip],{cwd:remote,env});
    const dest=path.join(temp,'published.zip');fs.writeFileSync(dest,data);
    const result=JSON.parse(command(temp,'python3',['-c',
      'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({n:z.read(n).decode() for n in z.namelist()}))',dest],env));
    for(const [name,bytes] of Object.entries(result)) a.equal(bytes,read(name),name);
  };
  return {temp,env,remote,writer,local,git,base,publish,dirty,advance,head,read,mode,calls,checkZip};
}

test('snapshot publisher preserves dirty checkout, staged outputs and latest live snapshots', t => {
  const f=fixture(t); f.dirty();
  for(const name of ['oi-radar-live.json','cg-snapshot.json','cap-snapshot.json','gex-snapshot.json'])
    f.advance(name,JSON.stringify({value:'server-'+name}));
  f.advance('DEPLOY.md','latest-notes'); const latest=f.head();
  const before=f.git(f.local,'status','--porcelain');
  const result=f.publish();a.equal(result.status,0,result.stdout+result.stderr);
  a.equal(f.git(f.remote,'rev-parse','main^'),latest);
  for(const name of owned) a.equal(f.read(name),JSON.stringify({value:'generated'}));
  for(const name of ['oi-radar-live.json','cg-snapshot.json','cap-snapshot.json','gex-snapshot.json'])
    a.equal(JSON.parse(f.read(name)).value,'server-'+name);
  a.equal(f.read('index.html'),'base-source');
  a.equal(f.read('DEPLOY.md'),'latest-notes'); f.checkZip();
  a.equal(f.git(f.local,'rev-parse','HEAD'),f.base);
  a.equal(f.git(f.local,'status','--porcelain'),before);
  a.equal(fs.readFileSync(path.join(f.local,zip),'utf8'),'stale-runner-zip');
  a.equal(f.git(f.local,'worktree','list','--porcelain').split('worktree ').length-1,1);
  a.equal(f.calls(),2);
});

test('snapshot publisher retries a racing collector and rebuilds/revalidates latest ZIP', t => {
  const f=fixture(t);f.dirty();f.mode('race');
  const r=f.publish();a.equal(r.status,0,r.stdout+r.stderr);a.match(r.stdout,/Main advanced/);
  a.equal(f.calls(),4);a.equal(JSON.parse(f.read('oi-radar-live.json')).value,'race-1');
  a.equal(f.read('index.html'),'base-source');
  a.equal(f.read('DEPLOY.md'),'raced-notes-1');f.checkZip();
  a.equal(f.git(f.remote,'rev-list','--count','main'), '3');
});

test('snapshot publisher no-op does not create a commit', t => {
  const f=fixture(t);const r=f.publish();a.equal(r.status,0,r.stderr);
  a.match(r.stdout,/Snapshots unchanged/);a.equal(f.head(),f.base);a.equal(f.calls(),2);
});

test('snapshot publisher refuses to replace concurrent offline model/data', t => {
  const f=fixture(t);f.dirty();f.advance('meta-label-model.json','{"value":"newer-validator"}');
  const latest=f.head(),r=f.publish();a.notEqual(r.status,0);a.match(r.stderr,/Concurrent offline snapshot/);
  a.equal(f.head(),latest);a.equal(f.calls(),0);
});

test('snapshot publisher gates failure before committing or pushing', t => {
  const f=fixture(t);f.dirty();f.mode('fail');const r=f.publish();
  a.notEqual(r.status,0);a.equal(f.head(),f.base);a.equal(f.calls(),1);
});

test('snapshot publisher does not retry permission/hook rejection', t => {
  const f=fixture(t);f.dirty();
  fs.writeFileSync(path.join(f.remote,'hooks/pre-receive'),'#!/bin/sh\necho permission-denied >&2\nexit 1\n',{mode:0o755});
  const r=f.publish();a.notEqual(r.status,0);a.match(r.stderr,/not a concurrency rejection/);
  a.equal(f.head(),f.base);a.equal(f.calls(),2);
});

test('snapshot publisher has bounded non-fast-forward retries without forcing updates', t => {
  const f=fixture(t);f.dirty();f.mode('raceAlways');const r=f.publish(2);
  a.notEqual(r.status,0);a.match(r.stderr,/rejected after 2 attempts/);a.equal(f.calls(),4);
  for(const name of owned) a.equal(JSON.parse(f.read(name)).value,'base');
});

test('snapshot publisher fails closed on missing generated model', t => {
  const f=fixture(t);fs.unlinkSync(path.join(f.local,'meta-label-model.json'));
  const r=f.publish();a.notEqual(r.status,0);a.equal(f.head(),f.base);a.equal(f.calls(),0);
});

for (const name of ['offline-validator.py','multi-oi-collector.py','decision.js',
                    'smc.js','meta-label.js','requirements.txt','new-scoring.js','index.html',
                    '.github/workflows/offline-validation.yml']) {
  test('snapshot publisher rejects stale generated-output provenance: '+name, t => {
    const f=fixture(t);f.dirty();f.advance(name,'changed input');const latest=f.head();
    const r=f.publish();a.notEqual(r.status,0);a.match(r.stderr,/Generated-output provenance changed/);
    a.ok(r.stderr.includes(name));a.match(r.stderr,/rerun collectors and validation/);
    a.equal(f.head(),latest);a.equal(f.calls(),0);
    for(const file of owned) a.equal(JSON.parse(f.read(file)).value,'base');
  });
}

test('snapshot publisher rechecks provenance after a rejected racing push', t => {
  const f=fixture(t);f.dirty();f.mode('raceCode');const r=f.publish();
  a.notEqual(r.status,0);a.match(r.stderr,/Generated-output provenance changed: offline-validator.py/);
  a.equal(f.calls(),2);a.equal(f.git(f.remote,'rev-list','--count','main'),'2');
  for(const name of owned) a.equal(JSON.parse(f.read(name)).value,'base');
});

test('snapshot publisher rechecks inline scoring provenance after a rejected push', t => {
  const f=fixture(t);f.dirty();f.mode('raceIndex');const r=f.publish();
  a.notEqual(r.status,0);a.match(r.stderr,/Generated-output provenance changed: index.html/);
  a.equal(f.calls(),2);a.equal(f.git(f.remote,'rev-list','--count','main'),'2');
  for(const name of owned) a.equal(JSON.parse(f.read(name)).value,'base');
});

test('snapshot publisher supports true depth-one Actions checkout and preserves newer live data', t => {
  const f=fixture(t,true);a.equal(f.git(f.local,'rev-parse','--is-shallow-repository'),'true');
  f.dirty();f.advance('cap-snapshot.json','{"value":"new-live-cap"}');const latest=f.head();
  const r=f.publish();a.equal(r.status,0,r.stdout+r.stderr);
  a.equal(f.git(f.remote,'rev-parse','main^'),latest);
  a.equal(f.read('cap-snapshot.json'),'{"value":"new-live-cap"}');f.checkZip();
});

test('snapshot publisher unchanged outputs preserve a newer complete server snapshot without push', t => {
  const f=fixture(t);f.advance('oi-radar-live.json','{"value":"new-live"}');
  command(f.writer,'python3',['tools/build_deploy_zip.py'],f.env);
  f.git(f.writer,'add',zip);f.git(f.writer,'commit','-m','fresh server ZIP');
  f.git(f.writer,'push','origin','main');const latest=f.head();
  const r=f.publish();a.equal(r.status,0,r.stderr);a.match(r.stdout,/Snapshots unchanged/);
  a.equal(f.head(),latest);a.equal(f.calls(),2);f.checkZip();
  a.equal(f.read('oi-radar-live.json'),'{"value":"new-live"}');
});

function prepareCandidate(f){
  for(const n of ['multi-oi-snapshot.json','validation.json','meta-label-candidate.json'])
    fs.writeFileSync(path.join(f.local,n),'{"value":"candidate-generated"}');
}
test('candidate-only publisher preserves production weights and rebuilds candidate ZIP',t=>{
  const f=fixture(t);prepareCandidate(f);
  f.advance('cap-snapshot.json','{"value":"new-cap"}');
  const r=f.publish(3,true);a.equal(r.status,0,r.stdout+r.stderr);
  a.equal(f.read('meta-label-model.json'),'{"value":"base"}');
  a.equal(f.read('meta-label-candidate.json'),'{"value":"candidate-generated"}');
  a.equal(f.read('cap-snapshot.json'),'{"value":"new-cap"}');f.checkZip();
});
test('candidate-only publisher rejects a changed production model source',t=>{
  const f=fixture(t);prepareCandidate(f);
  f.advance('meta-label-model.json','{"value":"new-production"}');const latest=f.head();
  const r=f.publish(3,true);a.notEqual(r.status,0);
  a.match(r.stderr,/Generated-output provenance changed: meta-label-model.json/);
  a.equal(f.head(),latest);a.equal(f.calls(),0);
});
test('candidate-only publisher never overwrites concurrent candidate output',t=>{
  const f=fixture(t);prepareCandidate(f);
  f.advance('meta-label-candidate.json','{"value":"new-candidate"}');const latest=f.head();
  const r=f.publish(3,true);a.notEqual(r.status,0);a.match(r.stderr,/Concurrent offline snapshot/);
  a.equal(f.head(),latest);a.equal(f.calls(),0);
});
