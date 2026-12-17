import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { views } from '../view.mjs'
import { describe } from '../../../wire-views.mjs'
import { programs } from '../program.mjs'

const pack = JSON.parse(await readFile(new URL('../pack.json', import.meta.url)))

// Drive the actual view functions with a resolved library snapshot, no open user library required.
function render(index, config, result) {
  const ports = [], labels = [], controls = [], changes = []
  const definition = describe({ ...pack.nodes[index], localType:pack.nodes[index].type })
  let hook = 0
  const React = {
    Fragment: Symbol('fragment'), useEffect() {}, useRef: value => ({current:value}),
    useState(value) {
      if (++hook===2) return [{key:'state:0',value:{libraries:[{id:'lib',name:'测试库'}],activeId:'lib'}},()=>{}]
      return [value,()=>{}]
    },
    createElement(type,props,...children) {
      if(typeof type==='function')return type(props)
      if(type==='select')controls.push(props)
      for (const value of children.flat(Infinity)) if(typeof value==='string')labels.push(value)
      return null
    },
  }
  views[definition.localType]({React,definition,Port:({id})=>{ports.push(id)},
    params:{settings:JSON.stringify({libraryId:'lib',ids:[],...config})},
    update:p=>changes.push(JSON.parse(p.settings)), result})
  assert.deepEqual(ports,['图像','文本','文件'])
  return {labels,controls,changes}
}

test('both asset cards use compact studio chrome and inline endpoint rails', async()=>{
  const css = await readFile(new URL('../view.mjs', import.meta.url), 'utf8')
  const shared = await readFile(new URL('../../../wire-views.mjs', import.meta.url), 'utf8')
  assert.match(shared, /className: 'wire-studio ' \+ className/)
  assert.match(css, /className:'nc-assets '\+\(importing\?'na-import':'na-output'\)/)
  assert.match(css, /\.na-ports\{position:absolute;top:2px/)
  for(const node of pack.nodes){
    assert.equal(node.frame,'custom')
    assert.ok(node.height<=330)
    assert.ok(node.minHeight<=310)
    assert.equal(node.ports.length,3)
  }
  assert.match(css,/\.na-import \.na-ports\{right:10px\}/)
  assert.match(css,/\.na-output \.na-ports\{left:10px\}/)
  assert.match(css,/\.na-line\{display:flex;flex:none;height:var\(--ws-height\)/)
  assert.match(css,/\.na-body\{position:relative;display:flex;flex-direction:column;flex:1/)
})

test('all import modes expose three stable endpoints and keep selection when changing mode',()=>{
  const fixed=render(0,{mode:'fixed',ids:['a']})
  assert.ok(fixed.labels.includes('取消选择'))
  fixed.controls[0].onChange({target:{value:'basket'}})
  assert.deepEqual(fixed.changes[0],{libraryId:'lib',ids:['a'],mode:'basket'})
  assert.ok(render(0,{mode:'basket'}).labels.includes('运行时按加入顺序读取选择篮'))
  assert.ok(render(0,{mode:'collection'}).labels.includes('请选择合集'))
})

test('three destinations expose the right controls and only preview this library’s receipt',()=>{
  const receipt={libraryId:'lib',ids:['x'],failed:0,target:'暂存箱'}
  assert.ok(render(1,{target:'inbox'},receipt).labels.includes('在资产库中查看'))
  assert.ok(!render(1,{target:'inbox'},{...receipt,libraryId:'other'}).labels.includes('在资产库中查看'))
  assert.ok(render(1,{target:'folder'}).labels.includes('链接文件夹'))
  assert.ok(render(1,{target:'collection'}).labels.includes('请选择合集'))
})

test('content cannot be injected into output through the saved parameter map',async()=>{
  await assert.rejects(programs.DSHAssetsOutput({ports:{},settings:{settings:'{"libraryId":"lib"}',文本:'never',文件:['never']}}),/至少/)
})
