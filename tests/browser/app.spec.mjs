import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises'; import { resolve } from 'node:path';
import validator from 'gltf-validator';
import { geometryGlb, parseGlb, writeGlb } from '../../src/glb.js';
import { quantizedGlb } from '../quantized-fixture.mjs';
import { KTX2, dracoGlb, texturedQuad } from '../compressed-fixtures.mjs';
import { unzipSync } from '../../src/vendor/three-mf/chunk-5WIV2BUJ.js';
import { readDocument } from '../../src/vendor/three-mf/index.js';
const origin=`http://127.0.0.1:${process.env.TEST_PORT??8765}`;
const simple=()=>geometryGlb([{positions:[0,0,0,1,0,0,0,1,0],indices:[0,1,2]}]);
function animated(){
 const {json,bin}=parseGlb(simple()),data=new Uint8Array(bin.length+32);data.set(bin);new Float32Array(data.buffer,bin.length,8).set([0,1,5,0,0,6,0,0]);
 const times=json.bufferViews.push({buffer:0,byteOffset:bin.length,byteLength:8})-1,values=json.bufferViews.push({buffer:0,byteOffset:bin.length+8,byteLength:24})-1;
 const input=json.accessors.push({bufferView:times,componentType:5126,count:2,type:'SCALAR',min:[0],max:[1]})-1,output=json.accessors.push({bufferView:values,componentType:5126,count:2,type:'VEC3'})-1;
 json.nodes[0].translation=[5,0,0];json.nodes[0].name='AnimatedTriangle';json.animations=[{name:'Move',samplers:[{input,output,interpolation:'LINEAR'}],channels:[{sampler:0,target:{node:0,path:'translation'}}]}];json.buffers[0].byteLength=data.length;return writeGlb(json,data);
}
async function downloaded(page,format,mode='original'){
 await page.locator('#export-content').selectOption(mode);await page.locator('#format-select').selectOption(format);
 const event=page.waitForEvent('download');await page.locator('#download-btn').click();const download=await event;const path=await download.path();return {bytes:await readFile(path),name:download.suggestedFilename()};
}
test.beforeEach(async({context,page})=>{
 await context.route('https://unpkg.com/three@0.169.0/**',async route=>{
  const suffix=new URL(route.request().url()).pathname.split('/three@0.169.0/')[1];
  await route.fulfill({body:await readFile(resolve('node_modules/three',suffix)),contentType:'application/javascript',headers:{'access-control-allow-origin':'*'}});
 });
 await page.goto('/');await expect(page.locator('#status-text')).not.toContainText('WebGL could not start');
 await expect(page.locator('#viewport canvas')).toBeVisible();
});
test('wireframe and reset never alter original bytes or regenerated primitives and animation',async({page})=>{
 const buffer=animated();await page.locator('#picker').setInputFiles({name:'animated.glb',mimeType:'model/gltf-binary',buffer:Buffer.from(buffer)});
 await expect(page.locator('#model-info')).toContainText('animated.glb');await page.locator('#wireframe').click();await page.locator('#reset').click();
 const original=await downloaded(page,'glb');expect(original.bytes.equals(Buffer.from(buffer))).toBe(true);
 const gltf=JSON.parse((await downloaded(page,'gltf')).bytes.toString());expect(gltf.animations.length).toBe(1);expect(gltf.meshes[0].primitives[0].mode??4).toBe(4);expect(gltf.nodes.find(n=>n.name==='AnimatedTriangle').translation).toEqual([5,0,0]);
 const result=await validator.validateBytes(new Uint8Array(original.bytes));expect(result.issues.numErrors).toBe(0);
});
test('failed replacement retains current asset and export filename',async({page})=>{
 await page.locator('#picker').setInputFiles({name:'first.glb',mimeType:'model/gltf-binary',buffer:Buffer.from(simple())});await expect(page.locator('#model-info')).toContainText('first.glb');
 await page.locator('#picker').setInputFiles({name:'failed.glb',mimeType:'model/gltf-binary',buffer:Buffer.from('bad')});await expect(page.locator('#status')).toHaveAttribute('data-kind','error');
 expect((await downloaded(page,'glb')).name).toBe('first.glb');
});
test('direct URL and public Meshy URL resolver load without credentials; blocked URL gives fallback',async({page,context})=>{
 await context.route('https://models.example.org/model.glb',r=>r.fulfill({body:Buffer.from(simple()),contentType:'model/gltf-binary',headers:{'access-control-allow-origin':'*'}}));
 await context.route('https://www.meshy.ai/meshyd-api/**',r=>r.fulfill({json:{code:'OK',result:{result:{texture:{modelUrl:'https://models.example.org/model.glb'}}}},headers:{'access-control-allow-origin':'*'}}));
 await page.locator('#model-url').fill('https://www.meshy.ai/3d-models/demo-12345678-1234-1234-1234-123456789abc');await page.locator('#url-btn').click();await expect(page.locator('#model-info')).toContainText('model.glb');
 await context.route('https://blocked.example.org/**',r=>r.abort());await page.locator('#model-url').fill('https://blocked.example.org/model.glb');await page.locator('#url-btn').click();await expect(page.locator('#status-text')).toContainText('Asset Lens');
});
test('textured sample paints, exports valid GLB and round-trips native paint metadata',async({page})=>{
 await page.locator('#sample-btn').click();await expect(page.locator('#model-info')).toContainText('unbothered-capybara');await page.locator('#color-count').fill('2');await page.locator('#paint-btn').click();
 await expect(page.locator('#paint-report')).toContainText('triangles',{timeout:60000});await expect(page.locator('#palette input')).toHaveCount(2);
 const glb=await downloaded(page,'glb','painted');const report=await validator.validateBytes(new Uint8Array(glb.bytes));expect(report.issues.numErrors).toBe(0);expect(parseGlb(glb.bytes).json.meshes[0].primitives[0].attributes.COLOR_0).toBeDefined();
 const {readDocument}=await import('../../src/vendor/three-mf/index.js');
 for(const slicer of ['prusa','bambu','orca']){
  await page.locator('#format-select').selectOption('3mf');await page.locator('#slicer-target').selectOption(slicer);await page.locator('#print-scale').fill('100');
  const file=await downloaded(page,'3mf','painted'),doc=readDocument(new Uint8Array(file.bytes),'paint.3mf');expect(doc.sourceTriangles).toBeGreaterThan(1000);expect(doc.palette.length).toBeGreaterThanOrEqual(2);expect(doc.paintedTriangles).toBeGreaterThan(0);
 }
 await page.screenshot({path:'test-results/painted-workflow.png',fullPage:true});
});
test('displayed geometry snapshot is a valid static GLB',async({page})=>{
 await page.locator('#sample-btn').click();await expect(page.locator('#model-info')).toContainText('unbothered-capybara');const glb=await downloaded(page,'glb','geometry');const report=await validator.validateBytes(new Uint8Array(glb.bytes));expect(report.issues.numErrors).toBe(0);expect(parseGlb(glb.bytes).json.materials).toBeUndefined();
});
test('OBJ material conversion does not produce an empty USDZ',async({page})=>{
 await page.locator('#picker').setInputFiles({name:'triangle.obj',mimeType:'text/plain',buffer:Buffer.from('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n')});await expect(page.locator('#model-info')).toContainText('triangle.obj');
 const file=await downloaded(page,'usdz');expect(file.bytes.subarray(0,2).toString()).toBe('PK');expect(file.bytes.toString()).toContain('Geometry_');
});
test('mobile controls remain usable and no asset fetch happens from a fragment alone',async({page,context})=>{
 let requests=0;await context.route('https://never.example.org/**',r=>{requests++;r.abort();});await page.setViewportSize({width:390,height:844});
 await page.goto('/#url='+encodeURIComponent('https://never.example.org/model.glb'));await expect(page.locator('#model-url')).toHaveValue('https://never.example.org/model.glb');expect(requests).toBe(0);expect(page.url()).toBe(origin+'/');
 await page.screenshot({path:'test-results/mobile-entry.png',fullPage:true});
});

test('extension page bundle captures an explicitly exposed real Three scene',async({page})=>{
 await page.evaluate(async()=>{const THREE=await import('three');const scene=new THREE.Scene();const model=new THREE.Mesh(new THREE.BoxGeometry(1,1,1),new THREE.MeshBasicMaterial());model.name='Authorized model';model.position.x=4;scene.add(model);const hidden=new THREE.Group();hidden.visible=false;hidden.add(new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshBasicMaterial()));scene.add(hidden);window[Symbol.for('meshy2glb.scene')]=scene;});
 await page.addScriptTag({path:'dist-extension/page-bundle.js'});
 const result=await page.evaluate(()=>{const api=window[Symbol.for('meshy2glb.capture.v1')],scan=api.scan();return {scan,meshes:api.export(scan.meshes.map(({scene,id})=>({scene,id})))};});
 expect(result.scan.meshes).toHaveLength(1);expect(Math.min(...result.meshes[0].positions.filter((_,i)=>i%3===0))).toBe(3.5);const glb=geometryGlb(result.meshes),report=await validator.validateBytes(new Uint8Array(glb));expect(report.issues.numErrors).toBe(0);
});

test('quantized GLB exports as standard float geometry in GLB and glTF',async({page})=>{
 await page.locator('#picker').setInputFiles({name:'quantized.glb',mimeType:'model/gltf-binary',buffer:Buffer.from(quantizedGlb())});await expect(page.locator('#model-info')).toContainText('quantized.glb');
 const glb=await downloaded(page,'glb'),doc=parseGlb(glb.bytes).json;expect(doc.extensionsRequired).toBeUndefined();expect(doc.accessors[doc.meshes[0].primitives[0].attributes.POSITION].componentType).toBe(5126);
 const report=await validator.validateBytes(new Uint8Array(glb.bytes));expect(report.issues.numErrors).toBe(0);
 const gltf=JSON.parse((await downloaded(page,'gltf')).bytes.toString());expect(gltf.extensionsUsed??[]).not.toContain('KHR_mesh_quantization');expect(gltf.accessors[gltf.meshes[0].primitives[0].attributes.POSITION].componentType).toBe(5126);
 const stl=await downloaded(page,'stl');expect(stl.bytes.readUInt32LE(80)).toBe(1);
});
test('printer preset caps colors, sizes the print in millimeters and exports one body per color',async({page})=>{
 await page.locator('#sample-btn').click();await expect(page.locator('#model-info')).toContainText('unbothered-capybara');
 await page.locator('#printer').selectOption('snapmaker-j1');await expect(page.locator('#color-count')).toHaveValue('2');await expect(page.locator('#printer-note')).toContainText('capped at 2');
 await page.locator('#printer').selectOption('bambu-a1-mini');await page.locator('#color-count').fill('3');await page.locator('#paint-btn').click();
 await expect(page.locator('#paint-report')).toContainText('triangles',{timeout:60000});await expect(page.locator('#palette input')).toHaveCount(3);
 await page.locator('#format-select').selectOption('3mf');await expect(page.locator('#slicer-target')).toHaveValue('bambu');
 await page.locator('#print-height').fill('500');const tall=Number(await page.locator('#print-scale').inputValue());await expect(page.locator('#print-size')).toContainText('Too large for Bambu Lab A1 mini');
 await page.locator('#fit-btn').click();await expect(page.locator('#print-size')).toContainText('Fits Bambu Lab A1 mini');expect(Number(await page.locator('#print-height').inputValue())).toBeCloseTo(179.82,1);
 await page.locator('#print-height').fill('60');expect(Number(await page.locator('#print-scale').inputValue())).toBeCloseTo(tall*60/500,1);await expect(page.locator('#print-size')).toContainText(/[\d.]+ × [\d.]+ × 60\.0 mm/);
 const {readDocument}=await import('../../src/vendor/three-mf/index.js');
 const painted=await downloaded(page,'3mf','painted'),paintDoc=readDocument(new Uint8Array(painted.bytes),'paint.3mf'),xs=paintDoc.objects[0].parts[0].mesh.vertices.filter((_,i)=>i%3===0),zs=paintDoc.objects[0].parts[0].mesh.vertices.filter((_,i)=>i%3===2);
 expect(zs.reduce((a,b)=>Math.min(a,b))).toBeCloseTo(0,4);expect(zs.reduce((a,b)=>Math.max(a,b))).toBeCloseTo(60,3);expect(xs.reduce((a,b)=>Math.min(a,b))+xs.reduce((a,b)=>Math.max(a,b))).toBeCloseTo(180,3);
 const parts=await downloaded(page,'3mf-parts','painted');expect(parts.name).toBe('unbothered-capybara-painted-parts.3mf');
 const doc=readDocument(new Uint8Array(parts.bytes),'parts.3mf');expect(doc.objects[0].parts.length).toBe(3);expect(new Set(doc.objects[0].parts.map(p=>p.defaultRegion)).size).toBe(3);
 const zip=await downloaded(page,'stl-parts','painted');expect(zip.name).toBe('unbothered-capybara-painted-parts.zip');expect(zip.bytes.subarray(0,2).toString()).toBe('PK');expect(zip.bytes.toString('latin1')).toContain('01-base-');
 const stl=await downloaded(page,'stl');let low=Infinity,high=-Infinity;for(let t=0;t<stl.bytes.readUInt32LE(80);t++)for(let c=0;c<3;c++){const z=stl.bytes.readFloatLE(84+t*50+12+c*12+8);low=Math.min(low,z);high=Math.max(high,z);}
 expect(low).toBeCloseTo(0,4);expect(high).toBeCloseTo(60,3);
 await page.locator('#print-ready').uncheck();await expect(page.locator('#size-rows')).toBeHidden();const raw=await downloaded(page,'stl');let far=0;for(let t=0;t<raw.bytes.readUInt32LE(80);t++)for(let c=0;c<9;c++)far=Math.max(far,Math.abs(raw.bytes.readFloatLE(84+t*50+12+c*4)));expect(far).toBeLessThan(5);
 await page.locator('#export-content').selectOption('painted');await page.locator('#format-select').selectOption('3mf-parts');await page.screenshot({path:'test-results/print-workflow.png',fullPage:true});
 await page.reload();await expect(page.locator('#printer')).toHaveValue('bambu-a1-mini');
});
test('mesh check reports damage, highlights it on request and leaves exports alone',async({page})=>{
 const positions=[0,0,0,1,0,0,1,1,0,0,1,0,0,0,1,1,0,1,1,1,1,0,1,1],indices=[0,2,1,0,3,2,4,5,6,4,6,7,0,1,5,0,5,4,1,2,6,1,6,5,2,3,7,2,7,6,3,0,4,3,4,7];
 const open=async(name,mesh)=>{const buffer=Buffer.from(geometryGlb([mesh]));await page.locator('#picker').setInputFiles({name,mimeType:'model/gltf-binary',buffer});await expect(page.locator('#model-info')).toContainText(name);return buffer;};
 const view=()=>page.locator('#viewport canvas').screenshot();
 const leaky=await open('leaky.glb',{positions,indices:indices.slice(3)});await expect(page.locator('#mesh-check')).toContainText('not closed. 3 open edges, 1 piece');
 const before=await view();await page.locator('#problems-btn').click();await expect(page.locator('#problems-key')).toBeVisible();await expect.poll(async()=>(await view()).equals(before)).toBe(false);
 expect((await downloaded(page,'glb')).bytes.equals(leaky)).toBe(true);
 await page.locator('#format-select').selectOption('stl');await page.locator('#print-height').fill('100');await expect(page.locator('#print-size')).not.toContainText('volume');
 await page.locator('#problems-btn').click();await expect.poll(async()=>(await view()).equals(before)).toBe(true);
 await page.locator('#problems-btn').click();await open('sound.glb',{positions,indices});await expect(page.locator('#mesh-check')).toContainText('closed, 1 piece.');
 await expect(page.locator('#problems-btn')).toBeHidden();await expect(page.locator('#problems-key')).toBeHidden();
 await page.locator('#format-select').selectOption('stl');await page.locator('#print-height').fill('100');await expect(page.locator('#print-size')).toContainText('Solid volume: 1,000 cm³');
});
test('repair closes a damaged model, exports the edit, and undo brings back the original bytes',async({page})=>{
 const positions=[0,0,0,1,0,0,1,1,0,0,1,0,0,0,1,1,0,1,1,1,1,0,1,1],indices=[0,2,1,0,3,2,4,5,6,4,6,7,0,1,5,0,5,4,1,2,6,1,6,5,2,3,7,2,7,6,3,0,4,3,4,7];
 const leaky=Buffer.from(geometryGlb([{positions,indices:indices.slice(3)}])),triangles=glb=>{const {json}=parseGlb(glb);return json.accessors[json.meshes[0].primitives[0].indices].count/3;};
 await page.locator('#picker').setInputFiles({name:'leaky.glb',mimeType:'model/gltf-binary',buffer:leaky});await expect(page.locator('#mesh-check')).toContainText('not closed');
 await page.locator('#print-check-btn').click();await expect(page.locator('#status-text')).toContainText('needs a closed mesh');
 await page.locator('#repair-btn').click();await expect(page.locator('#status-text')).toContainText('1 hole is larger than the size you set');await expect(page.locator('#mesh-check')).toContainText('3 open edges');
 await page.locator('#repair-size').fill('100');await page.locator('#repair-btn').click();await expect(page.locator('#status-text')).toContainText('1 hole filled');await expect(page.locator('#mesh-check')).toContainText('closed, 1 piece.');
 const fixed=await downloaded(page,'glb');expect(fixed.name).toBe('leaky-edited.glb');expect(triangles(fixed.bytes)).toBe(12);expect((await validator.validateBytes(new Uint8Array(fixed.bytes))).issues.numErrors).toBe(0);
 await page.locator('#format-select').selectOption('stl');await page.locator('#print-height').fill('50');await page.locator('#print-check-btn').click();await expect(page.locator('#print-check')).toContainText('At 50 × 50 × 50 mm: no overhangs');
 await page.locator('#min-wall').fill('60');await expect(page.locator('#print-check')).toBeEmpty();await page.locator('#print-check-btn').click();await expect(page.locator('#print-check')).toContainText('150.0 cm² (100% of the surface)');await expect(page.locator('#print-key')).toBeVisible();
 await page.locator('#print-height').fill('80');await expect(page.locator('#print-check')).toBeEmpty();await expect(page.locator('#print-key')).toBeHidden();
 await page.locator('#undo-btn').click();await expect(page.locator('#mesh-check')).toContainText('not closed');await expect(page.locator('#undo-btn')).toBeHidden();
 const back=await downloaded(page,'glb');expect(back.name).toBe('leaky.glb');expect(back.bytes.equals(leaky)).toBe(true);
});
test('reduction keeps textures, materials, mirrored nodes and clips',async({page})=>{
 const bytes=await page.evaluate(async()=>{
  const THREE=await import('three'),{GLTFExporter}=await import('three/addons/exporters/GLTFExporter.js'),canvas=document.createElement('canvas');canvas.width=canvas.height=8;canvas.getContext('2d').fillRect(0,0,8,8);
  const geometry=new THREE.SphereGeometry(1,64,48),half=geometry.index.count/2;geometry.addGroup(0,half,0);geometry.addGroup(half,half,1);
  const mesh=new THREE.Mesh(geometry,[new THREE.MeshStandardMaterial({map:new THREE.CanvasTexture(canvas)}),new THREE.MeshStandardMaterial({color:0xff0000})]);mesh.name='Ball';mesh.scale.x=-1;const scene=new THREE.Scene();scene.add(mesh);
  const clip=new THREE.AnimationClip('Turn',1,[new THREE.VectorKeyframeTrack('Ball.position',[0,1],[0,0,0,0,1,0])]);
  return [...new Uint8Array(await new GLTFExporter().parseAsync(scene,{binary:true,animations:[clip]}))];
 });
 await page.locator('#picker').setInputFiles({name:'ball.glb',mimeType:'model/gltf-binary',buffer:Buffer.from(bytes)});await expect(page.locator('#mesh-check')).toContainText('closed, 1 piece.');
 await page.locator('#reduce-target').fill('1500');await page.locator('#reduce-btn').click();await expect(page.locator('#status-text')).toContainText('Reduced.');
 // Inward faces would show here if the mirrored winding were not restored.
 await expect(page.locator('#mesh-check')).toContainText('closed, 1 piece.');
 const {json}=parseGlb((await downloaded(page,'glb')).bytes),primitives=json.meshes.flatMap(mesh=>mesh.primitives);
 expect(primitives).toHaveLength(2);expect(primitives.reduce((sum,p)=>sum+json.accessors[p.indices].count/3,0)).toBeLessThanOrEqual(1500);
 expect(primitives.every(p=>p.attributes.TEXCOORD_0!==undefined)).toBe(true);expect(json.materials).toHaveLength(2);expect(json.images).toHaveLength(1);expect(json.animations).toHaveLength(1);
 expect(json.accessors[primitives[0].attributes.POSITION].count).toBeLessThan(2000);
 await page.locator('#undo-btn').click();await expect(page.locator('#model-info')).toContainText('6,016 triangles');
});

const cube=(size=1)=>geometryGlb([{positions:[0,0,0,1,0,0,1,1,0,0,1,0,0,0,1,1,0,1,1,1,1,0,1,1].map(v=>v*size),indices:[0,2,1,0,3,2,4,5,6,4,6,7,0,1,5,0,5,4,1,2,6,1,6,5,2,3,7,2,7,6,3,0,4,3,4,7]}]);
const glbFile=(name,data)=>({name,mimeType:'model/gltf-binary',buffer:Buffer.from(data)});
// The four quarters of the first texture, as the app's own loader hands it to every export.
const quarters=(page,bytes,name='t.glb',extra=[])=>page.evaluate(async([data,name,extra])=>{
 const {loadModel}=await import('/src/model-loader.js'),files=extra.map(([n,d])=>new File([new Uint8Array(d)],n)),{object}=await loadModel({buffer:new Uint8Array(data).buffer,name,files});let map;object.traverse(o=>{map??=o.material?.map;});
 const c=document.createElement('canvas');c.width=map.image.width;c.height=map.image.height;const x=c.getContext('2d');x.drawImage(map.image,0,0);
 return {flipY:map.flipY,colorSpace:map.colorSpace,width:c.width,colors:[[.25,.25],[.75,.25],[.25,.75],[.75,.75]].map(([u,v])=>{const [r,g,b]=x.getImageData(c.width*u,c.height*v,1,1).data;return r>g&&r>b?'red':g>b?'green':'blue';})};
},[[...new Uint8Array(bytes)],name,extra.map(([n,d])=>[n,[...d]])]);

test('several models convert to one ZIP; a broken one is named and does not stop the rest',async({page})=>{
 await page.locator('#picker').setInputFiles([glbFile('one.glb',cube()),glbFile('broken.glb','bad'),{name:'one.obj',mimeType:'text/plain',buffer:Buffer.from('v 0 0 0\nv 1 0 0\nv 0 2 0\nf 1 2 3\n')}]);
 await expect(page.locator('#model-info')).toContainText('one.glb');await expect(page.locator('#batch-summary')).toContainText('3 models');
 await page.locator('#batch-format').selectOption('stl');await page.locator('#batch-height').fill('50');
 const event=page.waitForEvent('download');await page.locator('#batch-btn').click();const files=unzipSync(new Uint8Array(await readFile(await(await event).path())));
 expect(Object.keys(files)).toEqual(['one.stl','one (2).stl']);await expect(page.locator('#status-text')).toContainText('2 of 3 models converted');await expect(page.locator('#batch-failed li')).toHaveText([/^broken\.glb: /]);
 for(const [bytes,count] of [[files['one.stl'],12],[files['one (2).stl'],1]]){const view=new DataView(bytes.buffer,bytes.byteOffset);expect(view.getUint32(80,true)).toBe(count);let top=0;for(let t=0;t<count;t++)for(let k=0;k<3;k++)top=Math.max(top,view.getFloat32(84+t*50+12+k*12+8,true));expect(top).toBeCloseTo(50,3);}
 await page.locator('#picker').setInputFiles(glbFile('single.glb',cube()));await expect(page.locator('#batch')).toBeHidden();
});
test('a Draco GLB opens and exports as a plain one',async({page})=>{
 await page.locator('#picker').setInputFiles(glbFile('packed.glb',await dracoGlb(cube())));await expect(page.locator('#model-info')).toContainText('12 triangles');await expect(page.locator('#mesh-check')).toContainText('closed, 1 piece');
 const glb=await downloaded(page,'glb');expect(parseGlb(glb.bytes).json.extensionsUsed??[]).not.toContain('KHR_draco_mesh_compression');expect((await validator.validateBytes(new Uint8Array(glb.bytes))).issues.numErrors).toBe(0);
});
for(const kind of ['etc1s','uastc'])test(`a KTX2 texture (${kind}) opens the right way up and exports as a PNG`,async({page})=>{
 const source=texturedQuad(Buffer.from(KTX2[kind],'base64'),'image/ktx2',true),expected={flipY:false,colorSpace:'srgb',width:16,colors:['red','red','blue','green']};expect(await quarters(page,source)).toEqual(expected);
 await page.locator('#picker').setInputFiles(glbFile('ktx.glb',source));await expect(page.locator('#model-info')).toContainText('2 triangles');
 const glb=await downloaded(page,'glb'),{json}=parseGlb(glb.bytes);expect(json.extensionsUsed??[]).not.toContain('KHR_texture_basisu');expect(json.images[0].mimeType).toBe('image/png');expect(await quarters(page,glb.bytes)).toEqual(expected);
 // OBJ counts texture rows from the bottom, so the reloaded image is flipped on use instead.
 const files=unzipSync(new Uint8Array((await downloaded(page,'obj-zip')).bytes)),{'ktx.obj':obj,...rest}=files;expect(new TextDecoder().decode(obj)).toContain('vt 0 0');expect(await quarters(page,obj,'ktx.obj',Object.entries(rest))).toEqual({...expected,flipY:true});
});
test('a smaller GLB shrinks a large texture, keeps it upright, opens again and passes validation',async({page})=>{
 const png=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=1024;const x=c.getContext('2d');for(let i=0;i<256;i++)for(let j=0;j<256;j++){const v=(i*7+j*13)%60;x.fillStyle=j<128?`rgb(200,${v},${v})`:i<128?`rgb(${v},${v},200)`:`rgb(${v},200,${v})`;x.fillRect(i*4,j*4,4,4);}return c.toDataURL('image/png').split(',')[1];}),'base64');
 await page.locator('#picker').setInputFiles(glbFile('big.glb',texturedQuad(png,'image/png')));await expect(page.locator('#model-info')).toContainText('big.glb');await page.locator('#format-select').selectOption('glb-small');await page.locator('#max-texture').selectOption('512');
 const file=await downloaded(page,'glb-small'),{json}=parseGlb(file.bytes);expect(file.name).toBe('big-small.glb');expect(json.images[0].mimeType).toBe('image/jpeg');expect((await validator.validateBytes(new Uint8Array(file.bytes))).issues.numErrors).toBe(0);
 expect(await quarters(page,file.bytes)).toEqual({flipY:false,colorSpace:'srgb',width:512,colors:['red','red','blue','green']});
 await page.locator('#picker').setInputFiles(glbFile('cube.glb',cube()));await expect(page.locator('#model-info')).toContainText('cube.glb');await page.locator('#format-select').selectOption('glb-small');const packed=await downloaded(page,'glb-small');expect(parseGlb(packed.bytes).json.extensionsRequired).toEqual(['EXT_meshopt_compression']);
 await page.locator('#picker').setInputFiles(glbFile('again.glb',packed.bytes));await expect(page.locator('#mesh-check')).toContainText('closed, 1 piece');await expect(page.locator('#model-info')).toContainText('again.glb · GLB · 12 triangles');
 await page.locator('#format-select').selectOption('glb-small');await page.locator('#pack-geometry').uncheck();expect(parseGlb((await downloaded(page,'glb-small')).bytes).json.extensionsRequired).toBeUndefined();
});
test('a search page link chooses the export format for the model opened next',async({page})=>{
 await page.goto(`${origin}/convert/meshy-to-stl.html`);await page.locator('.action').click();await expect(page.locator('#viewport canvas')).toBeVisible({timeout:30000});await page.locator('#picker').setInputFiles(glbFile('cube.glb',cube()));await expect(page.locator('#model-info')).toContainText('cube.glb');await expect(page.locator('#format-select')).toHaveValue('stl');await expect(page.locator('#batch-format')).toHaveValue('stl');
});
test('a tetrahedron on its edge can be laid on a face, turned back and given a flat base, then saved as 3MF',async({page})=>{
 const c=[[1,1,1],[1,-1,-1],[-1,1,-1],[-1,-1,1]],tetra=geometryGlb([{positions:c.flat().map(v=>v+2),indices:[0,1,2,0,3,1,0,2,3,1,3,2]}]);
 await page.locator('#picker').setInputFiles(glbFile('tetra.glb',tetra));await expect(page.locator('#mesh-check')).toContainText('closed, 1 piece');await page.locator('#format-select').selectOption('3mf-plain');await page.locator('#print-height').fill('40');
 const height=async()=>{const doc=readDocument(new Uint8Array((await downloaded(page,'3mf-plain')).bytes),'t.3mf'),v=doc.objects[0].parts[0].mesh.vertices.filter((_,i)=>i%3===2);return {low:Math.min(...v),high:Math.max(...v),resting:v.filter(z=>z<1e-3).length};};
 expect(await height()).toEqual({low:0,high:40,resting:2});
 await page.locator('#orient-btn').click();await expect(page.locator('#status-text')).toContainText('Turned. Overhang');await expect(page.locator('#mesh-check')).toContainText('closed');expect((await height()).resting).toBe(3);
 await page.locator('#undo-btn').click();await expect(page.locator('#status-text')).toContainText('Back to the model');await expect(page.locator('#mesh-check')).toContainText('closed');await page.locator('#lay-btn').click();await expect(page.locator('#lay-btn')).toHaveAttribute('aria-pressed','true');
 const box=await page.locator('#viewport canvas').boundingBox();await page.mouse.click(box.x+box.width/2,box.y+box.height/2);await expect(page.locator('#status-text')).toContainText('picked face is on the bed');expect((await height()).resting).toBe(3);await expect(page.locator('#lay-btn')).toHaveAttribute('aria-pressed','false');
 await page.locator('#undo-btn').click();await expect(page.locator('#mesh-check')).toContainText('closed');await page.locator('#base-height').fill('5');await page.locator('#base-btn').click();await expect(page.locator('#status-text')).toContainText('Flat base cut');await expect(page.locator('#mesh-check')).toContainText('closed, 1 piece');
 const cut=await height();expect(cut.high).toBeCloseTo(35,2);// The edge's two ends, pushed up to the cut, and its four corners.
 expect(cut.resting).toBe(6);
});

test('smaller GLB leaves a cutout texture alone, because a canvas would lose the color around it',async({page})=>{
 const png=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=64;const x=c.getContext('2d');x.fillStyle='red';x.fillRect(8,8,40,40);return c.toDataURL('image/png').split(',')[1];}),'base64');
 await page.locator('#picker').setInputFiles(glbFile('leaf.glb',texturedQuad(png,'image/png')));await expect(page.locator('#model-info')).toContainText('leaf.glb');await page.locator('#format-select').selectOption('glb-small');
 const {json,bin}=parseGlb((await downloaded(page,'glb-small')).bytes),{byteOffset=0,byteLength}=json.bufferViews[json.images[0].bufferView];expect(json.images[0].mimeType).toBe('image/png');expect(Buffer.from(bin.subarray(byteOffset,byteOffset+byteLength)).equals(png)).toBe(true);
});
test('the batch goes away when another model opens, and undo keeps the chosen format',async({page,context})=>{
 await page.locator('#picker').setInputFiles([glbFile('one.glb',cube()),glbFile('two.glb',cube(2))]);await expect(page.locator('#batch')).toBeVisible();
 await context.route('https://models.example.org/other.glb',r=>r.fulfill({body:Buffer.from(cube()),contentType:'model/gltf-binary',headers:{'access-control-allow-origin':'*'}}));await page.locator('#model-url').fill('https://models.example.org/other.glb');await page.locator('#url-btn').click();await expect(page.locator('#model-info')).toContainText('other.glb');await expect(page.locator('#batch')).toBeHidden();
 await expect(page.locator('#mesh-check')).toContainText('closed');await page.locator('#format-select').selectOption('stl');await page.locator('#base-btn').click();await expect(page.locator('#status-text')).toContainText('Flat base cut');await page.locator('#undo-btn').click();await expect(page.locator('#status-text')).toContainText('Back to the model');await expect(page.locator('#format-select')).toHaveValue('stl');
});

test('a flat base that would open a gap between parts, or was cut for another print size, is refused',async({page})=>{
 // Two halves of a box that meet at x = 1. The second is stored far below and moved up by its node.
 const half=(x,open,lift)=>{const p=[];for(const v of [0,1,2,3,4,5,6,7])p.push(x+(v&1),(v>>1&1)*3-lift,v>>2&1);const quads=[[0,4,6,2],[1,3,7,5],[0,1,5,4],[2,6,7,3],[0,2,3,1],[4,5,7,6]].filter((_,i)=>i!==open);return {positions:p,indices:quads.flatMap(([a,b,c,d])=>[a,b,c,a,c,d])};};
 const {json,bin}=parseGlb(geometryGlb([half(0,1,0),half(1,0,1e4)]));json.nodes.find(node=>node.mesh===1).translation=[0,1e4,0];await page.locator('#picker').setInputFiles(glbFile('halves.glb',writeGlb(json,bin)));await expect(page.locator('#mesh-check')).toContainText('closed, 1 piece');
 await page.locator('#format-select').selectOption('stl');await page.locator('#print-height').fill('30');await page.locator('#base-height').fill('3.3');await page.locator('#base-btn').click();await expect(page.locator('#status-text')).toContainText('gaps where parts');await expect(page.locator('#undo-btn')).toBeHidden();
 await page.locator('#picker').setInputFiles(glbFile('cube.glb',cube()));await expect(page.locator('#model-info')).toContainText('cube.glb');await expect(page.locator('#mesh-check')).toContainText('closed');await page.locator('#format-select').selectOption('stl');
 await page.evaluate(()=>{document.getElementById('base-btn').click();const scale=document.getElementById('print-scale');scale.value='500';scale.oninput();});await expect(page.locator('#status-text')).toContainText('print size changed');await expect(page.locator('#undo-btn')).toBeHidden();
});

test('an OBJ export names a texture it had to leave out',async({page})=>{
 const {json,bin}=parseGlb(texturedQuad(Buffer.from(KTX2.etc1s,'base64'),'image/ktx2',true));json.materials[0].normalTexture={index:0,extensions:{KHR_texture_transform:{scale:[2,2]}}};json.extensionsUsed.push('KHR_texture_transform');const file=glbFile('two.glb',writeGlb(json,bin));
 await page.locator('#picker').setInputFiles([file,glbFile('cube.glb',cube())]);await expect(page.locator('#model-info')).toContainText('two.glb');await downloaded(page,'obj-zip');await expect(page.locator('#status-text')).toContainText('left out the normal texture of Paint');
 await page.locator('#batch-format').selectOption('obj-zip');const event=page.waitForEvent('download');await page.locator('#batch-btn').click();await event;await expect(page.locator('#status-text')).toContainText('2 of 2 models converted. See the notes');await expect(page.locator('#batch-failed li')).toHaveText([/^two\.glb: left out the normal texture/]);
});

test('the preview plays a clip on a part without a name, and on the root of a turned model',async({page})=>{
 const turned=await page.evaluate(async()=>{
  const THREE=await import('three'),{Viewer}=await import('/src/viewer.js'),{turnModel,liveClips}=await import('/src/mesh-edit.js');
  const root=new THREE.Group(),part=new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial());root.add(part);const spin=new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,1,0),1),track=name=>new THREE.QuaternionKeyframeTrack(name,[0,1],[...spin,...spin]),model=turnModel(root,[1,0,0]);
  const viewer=new Viewer({container:document.body.appendChild(document.createElement('div'))});viewer.loadObject(model);viewer.play(liveClips(model,[new THREE.AnimationClip('c',1,[track('.quaternion'),track(part.uuid+'.quaternion')])])[0]);viewer.mixer.update(.5);
  const outer=viewer.currentModel,inner=outer.children[0],result=[outer.quaternion.angleTo(model.quaternion),inner.quaternion.angleTo(spin),inner.children[0].quaternion.angleTo(spin)];viewer.dispose();return result;
 });
 for(const angle of turned)expect(angle).toBeLessThan(1e-3);
});
test('a batch whose ZIP cannot be built is split, and no model is lost',async({page})=>{
 const result=await page.evaluate(async bytes=>{
  const {convertBatch}=await import('/src/batch.js'),files=['a','b','c'].map(name=>new File([new Uint8Array(bytes)],name+'.glb')),real=Uint8Array,sizes=[];
  // Refuses any array that would hold more than one of these models, as a browser out of memory does.
  window.Uint8Array=new Proxy(real,{construct(target,args){if(typeof args[0]==='number'&&args[0]>bytes.length*1.5)throw new RangeError('Array buffer allocation failed');return Reflect.construct(target,args);}});
  try{const {converted,failed,archives}=await convertBatch(files,files,{format:'glb',onArchive:(data,number)=>sizes.push(number)});return {converted,failed,archives,sizes};}finally{window.Uint8Array=real;}
 },[...new Uint8Array(cube())]);
 expect(result).toEqual({converted:3,failed:[],archives:3,sizes:[1,2,3]});
});
