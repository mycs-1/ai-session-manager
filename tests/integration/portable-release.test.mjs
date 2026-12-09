import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';

test('解压安装：只发现 Codex，按磁盘上的压缩文件计数，卸载保留对话', () => {
  const root = path.resolve(import.meta.dirname,'../..');
  const zip = path.join(root,'release/AI-Session-Manager-macOS.zip');
  if (!fs.existsSync(zip)) execFileSync('/bin/bash',['scripts/build-release.sh'],{cwd:root});
  const home = fs.mkdtempSync('/tmp/aism-foreign-');
  try {
    execFileSync('/usr/bin/ditto',['-x','-k',zip,home]);
    const app='AI Session Manager.app', entry='Contents/Resources/runtime/bin/ai-sm.mjs';
    const source=path.join(home,'AI-Session-Manager',app,entry);
    const installed=path.join(home,'Applications',app,entry);
    const env={HOME:home,PATH:'/usr/bin:/bin',AI_SM_SOCKET:path.join(home,'daemon.sock')};
    const run=(cli,...args)=>JSON.parse(execFileSync(process.execPath,[cli,...args,'--json'],{cwd:home,env,encoding:'utf8'}));
    const codex=path.join(home,'.codex');
    const rollout=path.join(codex,'sessions','rollout-example.jsonl');
    fs.mkdirSync(path.dirname(rollout),{recursive:true});
    fs.writeFileSync(rollout+'.zst',Buffer.alloc(113));
    const db=new DatabaseSync(path.join(codex,'state_5.sqlite'));
    db.exec('CREATE TABLE threads(id TEXT,rollout_path TEXT,cwd TEXT,title TEXT,archived INTEGER,archived_at INTEGER)');
    db.prepare('INSERT INTO threads VALUES(?,?,?,?,0,NULL)').run('example',rollout,home,'示例');
    db.close();
    run(source,'install','--mode','enforce');
    // Hide system-wide applications from the host Mac, not the fixture's data directories.
    const config=path.join(home,'.config/ai-session-manager/config.json');
    const cfg=JSON.parse(fs.readFileSync(config));
    for(const tool of ['codex','dsh','antigravity']) Object.assign(cfg[tool],{appPath:path.join(home,'missing.app'),binaryPath:null,useAppServer:false});
    fs.writeFileSync(config,JSON.stringify(cfg));
    const doctor=run(installed,'doctor');
    assert.deepEqual(Object.fromEntries(doctor.tools.map(t=>[t.probe.tool,t.probe.installed])),{codex:true,dsh:false,antigravity:false});
    assert.deepEqual(run(installed,'dry-run').errors,[]);
    assert.equal(run(installed,'sessions','--sort','size').find(s=>s.sessionId==='example').diskSizeBytes,113);
    assert.equal(typeof run(installed,'orphans').totalOrphans,'number');
    const agents=path.join(home,'Library/LaunchAgents');
    for(const label of ['daemon','menubar']){
      const plist=fs.readFileSync(path.join(agents,'com.aisessionmanager.'+label+'.plist'),'utf8');
      assert.ok(plist.includes(home)); assert.ok(!plist.includes(os.homedir()));
    }
    run(source,'uninstall','--keep-data');
    assert.equal(fs.statSync(rollout+'.zst').size,113);
  } finally {fs.rmSync(home,{recursive:true,force:true})}
});
