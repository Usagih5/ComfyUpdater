import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirectoryTransaction } from '../src/main/core/directoryTransaction.ts';
for (let stop = 0; stop <= 3; stop++) test(`restart after ${stop} moves preserves protected data`, () => {
 const root = mkdtempSync(join(tmpdir(), 'comfyup-tx-'));
 try {
 const repo=join(root,'ComfyUI'), stage=join(root,'stage'), next=join(stage,'next'), old=join(stage,'old'), journal=join(stage,'transaction-active');
 mkdirSync(join(repo,'models'),{recursive:true}); mkdirSync(next,{recursive:true});
 writeFileSync(join(repo,'models','sentinel'),'unchanged'); writeFileSync(join(repo,'main.py'),'old'); writeFileSync(join(next,'main.py'),'new');
 const tx=DirectoryTransaction.create(root,journal);
 const moves=[[repo,old],[join(old,'models'),join(next,'models')],[next,repo]];
 for(let i=0;i<stop;i++) tx.move(...moves[i]);
 DirectoryTransaction.open(root,journal).rollback();
 DirectoryTransaction.open(root,journal).rollback();
 assert.equal(readFileSync(join(repo,'main.py'),'utf8'),'old');
 assert.equal(readFileSync(join(repo,'models','sentinel'),'utf8'),'unchanged');
 } finally {rmSync(root,{recursive:true,force:true});}
});
test('conflicts and legacy journals fail closed',()=>{
 const root=mkdtempSync(join(tmpdir(),'comfyup-tx-'));
 try {
 const file=join(root,'journal'),a=join(root,'a'),b=join(root,'b');
 writeFileSync(a,'a'); const tx=DirectoryTransaction.create(root,file);tx.move(a,b);writeFileSync(a,'conflict');
 assert.throws(()=>DirectoryTransaction.open(root,file).rollback(),/歧义/);assert.ok(existsSync(b));
 writeFileSync(file,JSON.stringify({root,backupId:'old'}));assert.throws(()=>DirectoryTransaction.open(root,file),/旧版/);
 } finally {rmSync(root,{recursive:true,force:true});}
});
