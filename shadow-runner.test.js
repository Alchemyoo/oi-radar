'use strict';
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const runner=require('./tools/shadow-runner.js');

test('shadow-runner headless cycle audits dual exit arms and persists snapshot cleanly',async()=>{
  await runner.selfTest();
});

test('shadow-runner systemd units, shell script, and frontend snapshot wiring exist',()=>{
  const root=__dirname;
  const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
  const dec=fs.readFileSync(path.join(root,'decision.js'),'utf8');
  const sh=fs.readFileSync(path.join(root,'tools/tokyo/shadow-runner.sh'),'utf8');
  const svc=fs.readFileSync(path.join(root,'tools/tokyo/shadow-runner.service'),'utf8');
  const tmr=fs.readFileSync(path.join(root,'tools/tokyo/shadow-runner.timer'),'utf8');
  a.ok(html.includes("'shadow-daemon-snapshot.json'"));
  a.ok(dec.includes('dcDaemonShadow'));
  a.ok(dec.includes('shadow-daemon-snapshot.json'));
  a.ok(sh.includes('tools/shadow-runner.js'));
  a.ok(sh.includes('push_data_branch.sh'));
  a.ok(svc.includes('shadow-runner.sh'));
  a.ok(tmr.includes('*:01,16,31,46:00'));
});
