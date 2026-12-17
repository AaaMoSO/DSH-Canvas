import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { WireHost } from '../../../wire-host.js'
import { fromWireDocument } from '../../../wire-document.js'
import { createLibraryService } from '../../../../dsh-assets/core/library.mjs'
import { createHandler } from '../../../../dsh-assets/core/http.mjs'
import { chooseFolder, fixedItems, collectionOptions, views } from '../view.mjs'
import { run as output } from '../nodes/DSHAssetsOutput.mjs'

const pack = JSON.parse(await fs.readFile(new URL('../pack.json',import.meta.url)))
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('two views, no exposed IDs, optional input ports, stable folder and pin choices',()=>{
  assert.deepEqual(Object.keys(views),['DSHAssetsImport','DSHAssetsOutput'])
  assert.deepEqual(pack.nodes.map(n=>n.type),Object.keys(views))
  assert.ok(pack.nodes.every(n=>n.view && n.fields[0].name==='settings'))
  for(const node of pack.nodes) assert.deepEqual(node.ports.map(p=>p.name),['图像','文本','文件'])
  assert.deepEqual(collectionOptions([{id:'1',name:'项目'},{id:'2',name:'子/层',parentId:'1'}]),[['1','项目'],['2','项目 › 子/层']])
  const info={roots:[{id:'a',folders:['F','G'],online:true},{id:'b',folders:['G'],online:true},{id:'c',folders:['F'],online:false}]}
  assert.equal(chooseFolder(info,'F').rootId,'a')
  assert.equal(chooseFolder(info,'G').rootId,'')
  assert.equal(chooseFolder(info,'F/sub').rootId,'')
  const items=fixedItems([{id:'1'}],[{id:'3',name:'pin'}],['3','2','1'])
  assert.equal(items[0].name,'pin')
  assert.ok(items[1].missing)
  assert.equal(items.length,3)
})

test('invalid or empty inputs are refused before any file operation', async()=>{
  const settings=JSON.stringify({libraryId:'test',target:'inbox'})
  await assert.rejects(output({settings},{}),/至少/)
  await assert.rejects(output({settings,文本:[42]},{}),/文本/)
  await assert.rejects(output({settings:JSON.stringify({libraryId:'test',prefix:'../x'}),文本:'x'},{}),/前缀/)
})

async function until(fn){
  for(let i=0;i<500;i++){const result=await fn(); if(result)return result; await delay(20)}
  throw Error('test run timeout')
}

test('Wire worker and temporary Assets service preserve choices, links, receipts and nested collections', {timeout:45000},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'nc-assets-bridge-'))
  const service=await createLibraryService({registry:path.join(root,'index.json'),intervalMs:0})
  const server=createServer()
  const exec=new WireHost(()=>origin)
  t.after(async()=>{
    await exec.cancelAll()
    await new Promise(resolve=>server.close(resolve))
    await service.close()
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()))
    assert.match(path.basename(root),/^nc-assets-bridge-/)
    await fs.rm(root,{recursive:true,force:true,maxRetries:5})
  })
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  const origin='http://127.0.0.1:'+server.address().port
  server.on('request',createHandler(service,origin))
  const {id:libraryId}=await service.dispatch({action:'create',root:path.join(root,'library')})
  const act=(action,p={})=>service.dispatch({libraryId,action,...p})
  const dir=path.join(root,'linked'),folder='作品/测试'
  await fs.mkdir(dir)
  const {rootId,job}=await act('link',{root:dir,folder})
  await until(async()=>(await act('state')).jobs.find(item=>item.id===job.id)?.status==='done')
  const inbox=(await act('info')).inbox.id
  const a=await act('ingest',{rootId:inbox,name:'sample.png',bytes:Buffer.from(image,'base64')})
  const b=await act('ingest',{rootId:inbox,name:'sample.txt',text:'测试'})
  const ids=[a.asset.id,b.asset.id]
  const linked={libraryId,view:'output',target:'folder',folder,rootId,prefix:'作品'}
  const runner=async(mode,target,ports=['图像','文本','文件'],collectionId)=>{
    const instance=(id,type,settings)=>({id,type:'dsh-assets/main/'+type,settings:{settings:JSON.stringify(settings)}})
    const graph=fromWireDocument({format:'canvas-wire',version:1,instances:[
      instance('import','DSHAssetsImport',{libraryId,mode,ids:mode==='fixed'?ids:[],collectionId}),
      instance('output','DSHAssetsOutput',target),
    ],connections:ports.map(name=>[['output',name],['import',name]])})
    const id=await exec.start({read:async()=>({graph,revision:'r1'})},{home:'local',workflow:'asset test',revision:'r1'})
    return until(()=>{const s=exec.state(id);return s.status!=='running'&&s})
  }
  const fixed=await runner('fixed',linked)
  assert.equal(fixed.status,'done',fixed.error)
  const saved=fixed.nodes.output.result
  assert.equal(saved.ids.length,4)
  assert.equal(saved.libraryId,libraryId)
  assert.equal((await act('get',{id:saved.ids[0]})).source.runId,fixed.id)
  assert.equal(await fs.readFile(path.join(dir,'作品_0001.png'),'base64'),image)
  assert.equal(await fs.readFile(path.join(dir,'作品_0002.txt'),'utf8'),'测试')
  assert.equal((await act('basket',{op:'state'})).total,0)
  await act('basket',{op:'add',ids:[b.asset.id]})
  await fs.writeFile(path.join(root,'config.json'),JSON.stringify({nodeIsolation:'process'}))
  const follow=await runner('basket',{libraryId,view:'output',target:'inbox'})
  assert.equal(follow.status,'done',follow.error)
  assert.equal(follow.nodes.output.result.ids.length,2)
  assert.equal((await act('basket',{op:'state'})).total,1)
  let partial
  const ctx={origin,report:record=>{partial=record}}
  await assert.rejects(output({settings:JSON.stringify(linked),图像:{images_b64:[image,'invalid']},文本:'next'},ctx),/已保存 2 项，失败 1 项/)
  assert.equal(partial.ids.length,2)
  const create=async(name,parentId)=>(await act('collection',{op:'create',name,parentId})).id
  const parent=await create('素材'),child=await create('图文',parent),sub=await create('图文',child)
  await act('collection',{op:'add',id:parent,ids:[b.asset.id]})
  await act('ingest',{collectionId:child,name:'child.txt',text:'子层文本'})
  const collected=await runner('collection',{libraryId,target:'collection',collectionId:sub},['文本'],parent)
  assert.equal(collected.status,'done',collected.error)
  assert.equal(collected.nodes.import.result.count,1)
  const result=collected.nodes.output.result
  assert.equal(result.ids.length,1)
  assert.equal((await act('text',{id:result.ids[0]})).text,'测试')
  assert.deepEqual((await act('query',{collectionId:sub})).items.map(a=>a.id),result.ids)
  assert.equal((await act('query',{collectionId:child})).total,1)
  assert.equal((await act('get',{id:result.ids[0]})).source.nodeId,'output')
  await act('collection',{op:'remove',id:sub})
  const failed=await runner('basket',{libraryId,target:'collection',collectionId:sub},['文本'])
  assert.equal(failed.status,'error')
  assert.match(failed.error,/合集不存在/)
  assert.equal((await act('basket',{op:'state'})).total,1)
  assert.equal((await fs.readdir(dir)).length,6)
  await act('unlink',{rootId,folder})
  await assert.rejects(output({settings:JSON.stringify(linked),文本:'stop'},ctx),/链接关系已变更/)
  assert.equal((await fs.readdir(dir)).length,6)
})
