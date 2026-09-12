// Offline fixtures only; compile these independent cores into a unique temporary directory.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temp = mkdtempSync(join(tmpdir(), 'comfy-resource-policy-'));
let count = 0;
async function test(name, fn) { await fn(); count++; console.log('PASS', name); }
try {
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--target', 'ES2020', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--strict', '--skipLibCheck', '--outDir', temp, ...['resourcePolicy','extensionCatalog','extensionNodeCatalog','componentCatalog'].map(n => join(root, 'src/main/core', n+'.ts'))], { stdio: 'pipe' });
  writeFileSync(join(temp, 'package.json'), '{"type":"module"}');
  const p = await import(pathToFileURL(join(temp, 'resourcePolicy.js')));
  const e = await import(pathToFileURL(join(temp, 'extensionCatalog.js')));
  const n = await import(pathToFileURL(join(temp, 'extensionNodeCatalog.js')));
  const c = await import(pathToFileURL(join(temp, 'componentCatalog.js')));
  await test('HTTPS credential/private/obfuscated address rejection', () => {
    for (const u of ['http://github.com/a/b','https://a:b@github.com/a','https://localhost/a','https://10.0.0.1/a','https://2130706433/a','https://0x7f000001/a','https://[::1]/a','https://github.com./a','https://host.local/a','https://github.com/a?token=x','https://github.com:444/a','https://github.com\\@127.0.0.1/']) assert.throws(() => p.publicHttps(u), u);
    for (const ip of ['127.0.0.1','10.1.1.1','172.16.0.1','192.168.1.1','169.254.169.254','100.64.0.1','::ffff:8.8.8.8','198.18.0.1']) assert.equal(p.isPublicAddress(ip), false);
    assert.equal(p.isPublicAddress('8.8.8.8'), true);
  });
  await test('mirror opt-in, host whitelist, source disclosure', () => {
    const url='https://github.com/org/repo';
    const m={enabled:true,userConfirmed:true,prefix:'https://mirror.example.com/proxy',originalHosts:['github.com']};
    assert.equal(p.resourceSource(url).actualSource,url);
    assert.equal(p.resourceSource(url,m).actualSource,'https://mirror.example.com/proxy/'+url);
    assert.equal(p.resourceSource(url,m).trusted,false);
    assert.throws(()=>p.resourceSource(url,{...m,userConfirmed:false}));
    assert.throws(()=>p.resourceSource('https://evil.example.com/a',m));
    assert.throws(()=>p.resourceSource(url,{...m,originalHosts:['evil.example.com']}));
  });
  const payload=JSON.stringify({custom_nodes:[{title:'Fixture Math',author:'Fixture',description:'English math nodes',reference:'https://github.com/Fixture/Math',files:['https://github.com/Fixture/Math.git'],install_type:'git-clone'},{title:'Fixture Copy',author:'Fixture',description:'Metadata only',reference:'https://github.com/Fixture/Copy',files:['https://raw.githubusercontent.com/Fixture/Copy/main/node.py'],install_type:'copy'}]});
  const now=()=>new Date('2026-09-12T00:00:00.000Z');
  await test('Manager real schema shape, repo identity, category, installed and search', async()=>{
    let data=null;
    const service=e.createExtensionCatalogService({cache:{read:async()=>data,write:async s=>{data=s;}},now,transport:async url=>({text:payload,actualSource:url})});
    const fresh=await service.load(true); assert.equal(fresh.status,'fresh'); assert.equal(fresh.catalog.license,null);
    const found=service.search(fresh.catalog,'math','git-plugin',['git@github.com:FIXTURE/math.git']);
    assert.equal(found.length,1); assert.equal(found[0].installed,true); assert.equal(found[0].license,null);
    assert.equal(fresh.catalog.entries[1].repoUrl,null);
    assert.equal((await service.load()).status,'stale');
    const offline=e.createExtensionCatalogService({cache:{read:async()=>data,write:async()=>{}},now,transport:async()=>{throw Error('offline');}});
    assert.equal((await offline.load(true)).status,'stale');
    data='{}'; assert.equal((await offline.load(true)).status,'unavailable');
    assert.throws(()=>e.parseManagerCatalog('{"custom_nodes":[{}]}'));
    assert.throws(()=>e.parseManagerCatalog(' '.repeat(e.CATALOG_MAX_BYTES+1)));
  });
  await test('metadata cache source tampering and transport redirects rejected',async()=>{
    const cache={read:async()=>JSON.stringify({schemaVersion:1,originalSource:e.MANAGER_CATALOG_URL,actualSource:'https://evil.example.com/',fetchedAt:now().toISOString(),payload}),write:async()=>{}};
    const service=e.createExtensionCatalogService({cache,now,transport:async()=>({text:payload,actualSource:'https://evil.example.com/'})});
    assert.equal((await service.load(true)).status,'unavailable');
  });
  await test('node map tuple adapter preserves collisions and skips raw code sources',async()=>{
    const text=JSON.stringify({'https://github.com/Fixture/A':[['Shared','A'],{title_aux:'A'}],'https://github.com/Fixture/B':[['Shared'],{title_aux:'B'}],'https://raw.githubusercontent.com/Fixture/C/main/a.py':[['C'],{title_aux:'C'}]});
    const parsed=n.parseExtensionNodeMap(text); assert.equal(parsed.entries.length,2);assert.equal(parsed.skippedSources,1);assert.equal(parsed.entries[1].nodeTypes[0],'Shared');
    let saved=null;
    const cache={read:async()=>saved,write:async s=>{saved=s;}};
    const service=n.createExtensionNodeCatalogService({cache,now,transport:async url=>({text,actualSource:url})});
    assert.equal((await service.load(true)).status,'fresh');assert.equal((await service.load()).catalog.updatedAt,now().toISOString());
    assert.throws(()=>n.parseExtensionNodeMap('{"https://github.com/a/b":[[],null]}'));
  });
  // Entirely synthetic wheel metadata, never shipped as a usable component catalog.
  const env={python:'3.11.9',torch:'2.5.1+cu124',cuda:'12.4',platform:'win32',arch:'x64',gpuArch:'sm_89'};
  const wheel={id:'fixture',component:'torch',version:'0.0.0',wheelUrl:'https://example.com/fixture-0.0.0-py3-none-any.whl',sha256:'a'.repeat(64),sourceUrl:'https://example.com/review',verifiedAt:'2026-09-01T00:00:00.000Z',license:'fixture-only',licenseSource:'https://example.com/license',compatibility:[env]};
  const manifest=()=>JSON.stringify({schemaVersion:1,wheels:[wheel]});
  const approval={userReviewed:true,now:now()};
  await test('empty builtins, review gate, exact all-dimension matrix, immutable preview',()=>{
    assert.equal(c.BUILTIN_COMPONENTS.length,0);assert.throws(()=>c.importReviewedManifest(manifest(),{userReviewed:false}));
    const service=c.createComponentCatalogService(manifest(),approval);
    for(const key of Object.keys(env)) assert.throws(()=>service.preview('fixture',{...env,[key]:'unknown'}));
    assert.throws(()=>service.preview('fixture',{...env,python:'3.11.8'}));
    const plan=service.preview('fixture',env);assert.equal(plan.requiredSnapshot,'python-directory');assert.throws(()=>{plan.wheel.sha256='b'.repeat(64);});
    const bad={...wheel,sha256:''};assert.throws(()=>c.importReviewedManifest(JSON.stringify({schemaVersion:1,wheels:[bad]}),approval));
    assert.equal(c.verifyWheelHash(Buffer.from('abc'),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'),true);
  });
  await test('snapshot precedes mutation, failed receipt cannot install, preview single-use',async()=>{
    const steps=[];
    const executor={run:async(request,body)=>{assert.equal(request.requiredSnapshot,'python-directory');return body({snapshot:async()=>{steps.push('snapshot');return {id:'s',environmentId:'env',scope:'python-directory',verified:true,durable:true};},installWheel:async()=>{steps.push('install');}});}};
    const service=c.createComponentCatalogService(manifest(),approval,executor);const plan=service.preview('fixture',env);const confirmation={confirmed:true,environmentId:'env',current:env};
    await assert.rejects(service.install(plan,{...confirmation,confirmed:false}));
    await service.install(plan,confirmation);assert.deepEqual(steps,['snapshot','install']);await assert.rejects(service.install(plan,confirmation));
    let mutated=false;
    const bad=c.createComponentCatalogService(manifest(),approval,{run:async(_,body)=>body({snapshot:async()=>({id:'bad',environmentId:'other',scope:'python-directory',verified:true,durable:true}),installWheel:async()=>{mutated=true;}})});
    await assert.rejects(bad.install(bad.preview('fixture',env),confirmation));assert.equal(mutated,false);
    const noExecutor=c.createComponentCatalogService(manifest(),approval);await assert.rejects(noExecutor.install(noExecutor.preview('fixture',env),confirmation));
  });
  console.log(`${count} resource-policy groups passed (offline temporary fixtures)`);
} finally { rmSync(temp,{recursive:true,force:true}); }
