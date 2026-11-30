import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { previewMigrationConflicts, migrationPackageIdentity } from '../src/main/core/migrationConflicts.ts';

test('default vae overlap uses SHA, including equal-size different bytes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'migration-conflicts-'));
  try {
    const source = path.join(root,'source'), packaged = path.join(root,'package');
    const relative = path.join('ComfyUI','models','vae_approx');
    await fs.mkdir(path.join(source,relative),{recursive:true}); await fs.mkdir(path.join(packaged,relative),{recursive:true});
    await fs.writeFile(path.join(source,relative,'taesdxl_encoder.pth'),'same'); await fs.writeFile(path.join(packaged,relative,'taesdxl_encoder.pth'),'same');
    const items = [{source:path.join(source,'ComfyUI','models'),label:'ComfyUI/models',strategy:'copy'}];
    let conflicts = await previewMigrationConflicts(packaged,items);
    assert.equal(conflicts[0].action,'skip-identical');
    await fs.writeFile(path.join(packaged,relative,'taesdxl_encoder.pth'),'diff');
    conflicts = await previewMigrationConflicts(packaged,items);
    assert.equal(conflicts[0].action,'source-preserve-package'); assert.notEqual(conflicts[0].sourceSha256,conflicts[0].packageSha256);
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});

test('directory package identity binds same-size bytes',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'migration-identity-'));
  try { await fs.writeFile(path.join(root,'file'),'aaaa'); const before=await migrationPackageIdentity(root); await fs.writeFile(path.join(root,'file'),'bbbb'); const after=await migrationPackageIdentity(root); assert.notEqual(before.sha256,after.sha256); }
  finally { await fs.rm(root,{recursive:true,force:true}); }
});
