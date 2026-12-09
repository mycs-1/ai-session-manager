import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SessionSizeCalculator} from '../../dist/size-calculator.js';

test('session size follows nested creates, writes and removals without counting project data', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'aism-size-property-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const base=path.join(root,'brain','sample','nested');fs.mkdirSync(base,{recursive:true});
  fs.writeFileSync(path.join(root,'project-source'),Buffer.alloc(8192));
  const calc=new SessionSizeCalculator(root), expected=new Map();
  for(let i=1;i<65;i++){
    const name=String(i%7),file=path.join(base,name);
    if(i%3===0){fs.rmSync(file,{force:true});expected.delete(name);}
    else{fs.writeFileSync(file,Buffer.alloc(i));expected.set(name,i);}
    assert.equal(calc.measure({tool:'antigravity',sessionId:'sample'}).diskSizeBytes,[...expected.values()].reduce((a,b)=>a+b,0));
  }
});
