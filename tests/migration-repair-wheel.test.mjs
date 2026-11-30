import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {wheelLockScript} from '../src/main/core/migrationRepairRuntime.ts';
const python=process.env.REPAIR_TEST_PYTHON || (process.platform==='win32' ? execFileSync('py',['-3','-I','-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim() : 'python3');
test('local controlled wheel metadata lock pins hashes and rejects protected/nonwheel payloads without install',async()=>{
 const base=await mkdtemp(join(tmpdir(),'wheel-lock-test-'));try{const scripts=join(base,'trusted');const artifacts=join(base,'artifacts');await mkdir(scripts);await mkdir(artifacts);const script=join(scripts,'lock.py');await writeFile(script,wheelLockScript);const lock=join(base,'lock.txt');
 const fixture="import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr(sys.argv[2]+'-1.0.dist-info/METADATA','Metadata-Version: 2.1\\nName: '+sys.argv[2]+'\\nVersion: 1.0\\n'); z.close()";
 execFileSync(python,['-I','-c',fixture,join(artifacts,'example-1.0-py3-none-any.whl'),'example'],{cwd:scripts});execFileSync(python,['-I',script,artifacts,lock],{cwd:scripts});assert.match(await readFile(lock,'utf8'),/^example==1\.0 --hash=sha256:[a-f0-9]{64}\r?\n$/);
 execFileSync(python,['-I','-c',fixture,join(artifacts,'torch-1.0-py3-none-any.whl'),'torch'],{cwd:scripts});assert.throws(()=>execFileSync(python,['-I',script,artifacts,lock],{cwd:scripts,stdio:'pipe'}));await rm(join(artifacts,'torch-1.0-py3-none-any.whl'));await writeFile(join(artifacts,'source.tar.gz'),'no source');assert.throws(()=>execFileSync(python,['-I',script,artifacts,lock],{cwd:scripts,stdio:'pipe'}));
 await rm(join(artifacts,'source.tar.gz'));await rm(join(artifacts,'example-1.0-py3-none-any.whl'));
 const malicious="import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],'w'); z.writestr('example-1.0.dist-info/METADATA','Metadata-Version: 2.1\\nName: example\\nVersion: 1.0\\n'+('Requires-Dist: bad @ https://invalid/a.whl\\n' if sys.argv[2]=='url' else '')); n=sys.argv[2]; i=zipfile.ZipInfo(n); i.external_attr=(0o120777<<16) if n=='symlink' else 0; z.writestr(i,'bad'); z.writestr(i,'duplicate') if n=='duplicate' else None; z.close()";
 for(const name of ['../escape','/absolute','C:/drive','bad\\\\name','duplicate','symlink','url']){const file=join(artifacts,'example-1.0-py3-none-any.whl');execFileSync(python,['-I','-c',malicious,file,name],{cwd:scripts,stdio:'pipe'});assert.throws(()=>execFileSync(python,['-I',script,artifacts,lock],{cwd:scripts,stdio:'pipe'}),name);await rm(file);}
 }finally{await rm(base,{recursive:true,force:true});}
});
