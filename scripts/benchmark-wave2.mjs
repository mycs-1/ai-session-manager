// Run after building. Reads tool state; keeps the dry-run registry, logs and socket in a disposable home.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {createAdapters} from '../dist/adapters/index.js';
import {SessionSizeCalculator} from '../dist/size-calculator.js';
import {ConfigManager} from '../dist/config.js';
import {SessionManagerDaemon} from '../dist/daemon/daemon.js';
const home=os.homedir();
const dir=fs.mkdtempSync('/tmp/aism-bench-');
const common={appPath:path.join(dir,'missing.app'),binaryPath:null};
const config={
  codex:{...common,dataDir:path.join(home,'.codex'),useAppServer:false},
  antigravity:{...common,dataDir:path.join(home,'.gemini/antigravity'),configDir:path.join(home,'.gemini/config')},
  dsh:{...common,dataDir:path.join(home,'.dsh')}
};
async function timed(label,op) {
  const start=performance.now(), result=await op();
  console.log(label,(performance.now()-start).toFixed(2)+' ms',Array.isArray(result)?result.length:'');
  return result;
}
try {
  if (!process.argv.includes('--daemon')) {
    const rows=[];
    for(const adapter of Object.values(createAdapters({config}))){
      try {
        const items=await timed(adapter.tool+' cold',()=>adapter.listSessions());
        await timed(adapter.tool+' hot',()=>adapter.listSessions());
        rows.push([new SessionSizeCalculator(config[adapter.tool].dataDir),items]);
      } finally {adapter.close?.();}
    }
    for(const label of ['cold','hot']) await timed('measure '+label,()=>rows.flatMap(([c,s])=>s.map(item=>c.measure(item))));
    for(const label of ['cold','hot']) await timed('incremental batch '+label,()=>rows.flatMap(([c,s])=>[...c.measureBatch(s).values()]));
    execFileSync(process.execPath,['--max-semi-space-size=4',process.argv[1],'--daemon'],{stdio:'inherit'});
  } else {
    const socketPath=path.join(dir,'s');
    const configManager=new ConfigManager({homeDir:dir,appDataDir:dir,configPath:path.join(dir,'config'),overrides:{...config,mode:'dry_run',socketPath,dbPath:path.join(dir,'registry.sqlite'),auditLogPath:path.join(dir,'audit'),daemonLogPath:path.join(dir,'log')}});
    const daemon=new SessionManagerDaemon({configManager});
    try {
      await daemon.start();
      await daemon.scanLegacyOrphans({refresh:true});
      await wait(5000);
      await timed('orphans cached',()=>daemon.scanLegacyOrphans());
      await timed('orphans refreshed',()=>daemon.scanLegacyOrphans({refresh:true}));
      await timed('persisted size read',()=>daemon.db.listSessions());
      const start=performance.now(),cpu=process.cpuUsage();
      await wait(10000);
      const used=process.cpuUsage(cpu);
      console.log('CPU',((used.system+used.user)/((performance.now()-start)*10)).toFixed(2)+'%','RSS',(process.memoryUsage().rss/1048576).toFixed(2)+' MiB');
    } finally {await daemon.stop();}
  }
} finally {fs.rmSync(dir,{recursive:true,force:true});}
