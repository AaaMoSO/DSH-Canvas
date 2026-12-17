// The studio frame supplies a draggable header, shared controls and a flexible preview surface.
const css = `
.wire-studio.nc-assets{--fill:var(--c2-soft);--accent:var(--brand);--rail:39px}
.nc-assets *{box-sizing:border-box;min-width:0}
.nc-assets .na-body{position:relative;display:flex;flex-direction:column;flex:1;min-height:0;padding:2px var(--ws-inset) 10px;gap:var(--ws-gap);overscroll-behavior:contain}
.nc-assets .na-ports{position:absolute;top:2px;display:grid;grid-auto-rows:var(--ws-height);gap:var(--ws-gap);align-items:center;pointer-events:none;user-select:none}
.nc-assets.na-import .na-ports{right:10px}
.nc-assets.na-output .na-ports{left:10px}
.nc-assets.na-import .na-line{margin-right:var(--rail)}
.nc-assets.na-output .na-line{margin-left:var(--rail)}
.nc-assets .na-line{display:flex;flex:none;height:var(--ws-height);align-items:center;gap:6px}
.nc-assets .na-line>.ws-field{flex:1 1 auto}
.nc-assets .ws-field>span{min-width:48px}
.nc-assets .na-dim{flex:1;color:var(--muted);overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.nc-assets .na-library{color:var(--c2-ink);font-weight:500}
.nc-assets .na-library svg{flex:none;color:var(--muted)}
.nc-assets .na-refresh,.nc-assets .na-mini{padding:0 4px;border:none;background:transparent;height:22px;color:var(--muted)}
.nc-assets .na-refresh{display:grid;place-items:center;width:23px}
.nc-assets .na-refresh:hover,.nc-assets .na-mini:hover:enabled{background:var(--fill);color:var(--c2-ink)}
.nc-assets .na-note{color:var(--c2-danger);flex:none;font-size:11px;line-height:16px;max-height:32px;overflow:auto;overflow-wrap:anywhere}
.nc-assets .na-box{display:flex;min-height:48px;container-type:size}
.nc-assets .na-feedback{display:flex;flex-direction:column;flex:1;min-height:48px;gap:4px;overflow:auto;scrollbar-width:thin}
.nc-assets .na-empty span{max-height:3em;overflow:auto;scrollbar-width:thin}
@container (height < 86px){.nc-assets .na-empty svg{display:none}.nc-assets .na-empty{padding:3px 6px;gap:2px}}
.nc-assets .na-empty{display:flex;flex-direction:column;justify-content:center;align-items:center;gap:6px;width:100%;padding:6px 12px;text-align:center;font-size:11px;line-height:1.45;color:var(--muted);overflow-wrap:anywhere}
.nc-assets .na-empty svg{flex:none;color:var(--muted)}
.nc-assets .na-empty strong{font-weight:500;color:var(--c2-ink)}
.nc-assets .na-grid{flex:1;overflow:auto;overscroll-behavior:contain;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(61px,100%),1fr));align-content:start;gap:5px;padding:5px;scrollbar-width:thin}
.nc-assets .na-tile{aspect-ratio:1;display:flex;align-items:center;justify-content:center;position:relative;overflow:hidden;padding:0;margin:0;font:inherit;font-size:11px;overflow-wrap:anywhere;text-align:center;border-radius:7px;background:var(--fill);color:inherit;border:1px solid var(--line)}
.nc-assets button.na-tile{cursor:pointer}
.nc-assets .na-tile:hover{border-color:var(--muted)}
.nc-assets .na-tile[aria-pressed=true]{border:2px solid var(--accent)}
.nc-assets .na-tile b{position:absolute;top:2px;right:2px;background:var(--accent);border-radius:6px;font-size:10px;padding:1px 4px;color:var(--c2-bg)}
.nc-assets .na-tile em{position:absolute;bottom:1px;left:1px;padding:1px 4px;background:var(--fill);font-style:normal;border-radius:3px}
.nc-assets img{width:100%;height:100%;object-fit:cover}
.nc-assets .na-float{position:absolute;pointer-events:none;inset:0;background:var(--c2-bg);display:flex;align-items:center;gap:8px;padding:6px;overflow:hidden;overflow-wrap:anywhere}
.nc-assets .na-float img{width:100%;height:68%;object-fit:contain}
.nc-assets .na-float span{flex:1;max-height:100%;overflow:hidden;white-space:pre-wrap}
.nc-assets .na-tile span{max-height:100%;padding:3px;overflow:hidden}
.nc-assets .na-actions{gap:4px;min-height:22px}
.nc-assets .na-actions .na-dim{font-size:11px}
`

const paths = {
  input:'M3 13v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4M10 2v11m-4-4 4 4 4-4',
  output:'M3 13v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4M10 13V2M6 6l4-4 4 4',
  reload:'M17 4v5h-5M3 16v-5h5M3.6 7a7 7 0 0 1 13.2 1M16.4 13a7 7 0 0 1-13.2-1',
  library:'M2 4h4v12H2zM8 4h3v12H8zM13 5l3-1 3 11-3 1z',
  offline:'M3 3l14 14M6 4h8l4 8v3M3 9l-1 3v5h12M2 12h5l1 2h4',
  files:'M2 6h5l2 2h9v9H2zM4 3h6l2 2h4',
}
const offline = message => /library root does not exist|目录不存在|目录离线|无法打开资源库/i.test(message || '')

const stop = e => e.stopPropagation()
const kinds = {image:'图像',video:'视频',audio:'音频',text:'文本',prompt:'提示词',document:'文档',model:'模型',workflow:'工作流',other:'文件'}
const readable = ['text','prompt','workflow']
const media = ['image','video']
const headers = {'content-type':'application/json','x-dsh-assets':'1'}
async function request(path, signal, data) {
  const res = await fetch(path, {cache:'no-store', signal, ...(data ? {method:'POST', headers, body:JSON.stringify(data)} : {})})
  const v = await res.json().catch(() => null)
  if (!res.ok || !v?.ok) throw Error(v?.error || '请检查 DSH Assets 是否启用')
  return v.result ?? v
}
const action = (libraryId, action, params, signal) => request('/dsh-assets/action',signal,{libraryId,action,...params})
const query = (id, ids, signal) => action(id,'query',{ids,limit:Math.min(1000,ids.length)},signal).then(v=>v.items)

export function folderChoices(info, folder) {
  return (info?.roots || []).filter(root=>root.folders.includes(folder))
}
export function chooseFolder(info, folder) {
  const live = folderChoices(info,folder).filter(r=>r.online)
  return {folder,rootId:live.length===1 ? live[0].id : ''}
}
export function fixedItems(basket, resolved, ids) {
  const listed = new Set(basket.map(a=>a.id)), known = new Map(resolved.map(a=>[a.id,a]))
  const pinned = ids.filter(id=>!listed.has(id)).map(id=>({...known.get(id),id,missing:!known.has(id),outside:true}))
  return [...pinned,...basket]
}
export function collectionOptions(collections=[]) {
  const index = new Map(collections.map(item=>[item.id,item]))
  return collections.map(item=>{
    const parts = [], seen = new Set()
    for (let c=item; c && !seen.has(c.id); c=index.get(c.parentId)) {
      seen.add(c.id)
      parts.unshift(c.name)
    }
    return [item.id,parts.join(' › ')]
  }).sort((a,b)=>a[1].localeCompare(b[1],'zh-CN',{numeric:true}))
}
function openAssets(libraryId, ids, notify, page='basket') {
  const event = new CustomEvent('dsh-assets:open',{cancelable:true,detail:{libraryId,ids,page}})
  if (window.dispatchEvent(event)) notify('请打开 DSH Assets 面板或刷新页面后重试')
}

function createView(React) {
  const {createElement:h,useEffect,useState,useRef} = React
  const icon = (name,size=16) => h('svg',{width:size,height:size,viewBox:'0 0 20 20',fill:'none',stroke:'currentColor',strokeWidth:1.55,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:paths[name]}))
  const row = (...children) => h('div',{className:'ws-row na-actions'},...children)
  const line = (...children) => h('div',{className:'na-line'},...children)
  const dim = s => h('span',{className:'na-dim',title:s},s)
  const note = s => s && h('div',{className:'na-note',role:'alert',title:s},offline(s)?'资源库离线，请检查存储位置':s)
  const warn = s => s && h('div',{className:'na-note',role:'status',title:s,style:{color:'var(--c2-warn)'}},offline(s)?'资源库离线，请检查存储位置':s)
  const button = (title,click,disabled=false) => h('button',{type:'button',className:'ws-button na-mini',onClick:click,disabled},title)
  const field = (title,element) => h('label',{className:'ws-field'},h('span',null,title),element)
  const select = (title,value,options,change,disabled=false) => field(title,h('select',{
    'aria-label':title,
    value,disabled,title:options.find(([id])=>id===value)?.[1],onChange:e=>change(e.target.value),
  },options.map(([id,label,off])=>h('option',{key:id,value:id,disabled:!!off},label))))

  function useData(key, load) {
    const [data, set] = useState({})
    useEffect(()=>{
      if (!key) return
      const controller = new AbortController(), signal = controller.signal
      load(signal).then(value=>{if (!signal.aborted) set({key,value})},e=>{if (!signal.aborted) set({key,error:e.message})})
      return ()=>controller.abort()
    },[key])
    return data.key===key ? data : {}
  }

  function Thumbnail({libraryId,a}) {
    const [failed,setFailed] = useState(false)
    const src = '/dsh-assets/file?' + new URLSearchParams({libraryId,id:a.id,thumb:'1',v:a.revision})
    return media.includes(a.kind) && !failed ? h('img',{loading:'lazy',src,alt:'',draggable:false,onError:()=>setFailed(true)}) :
      h('span',null,a.missing?'已失效':(kinds[a.kind]||'文件'),h('br'),a.name)
  }
  function Empty({message,problem}) {
    const missing = offline(problem)
    const label = missing ? '资源库离线' : problem ? '无法读取资产库' : ''
    const hint = missing ? '请检查存储位置，再点击右上角刷新' : problem || message
    return h('div',{className:'ws-stage na-box'},h('div',{className:'na-empty',role:'status',title:problem || message},
      icon(problem?'offline':'files',20), label && h('strong',null,label), h('span',null,hint)))
  }
  function Grid({libraryId,items,selected,toggle,empty,problem}) {
    const [hover,show] = useState(null), timer = useRef()
    const clear = ()=>{clearTimeout(timer.current);show(null)}
    function preview(e,id){
      clear()
      const tile=e.currentTarget.getBoundingClientRect(),grid=e.currentTarget.parentElement.getBoundingClientRect()
      const left=tile.left+tile.width/2>grid.left+grid.width/2
      timer.current=setTimeout(()=>show({id,left}),520)
    }
    useEffect(()=>()=>clearTimeout(timer.current),[])
    const a = items.find(item=>item.id===hover?.id)
    const text = useData(a && readable.includes(a.kind) ? libraryId+':'+a.id+':'+a.revision : '',signal=>action(libraryId,'text',{id:a.id},signal))
    if (!items.length) return h(Empty,{message:empty,problem})
    return h('div',{className:'ws-stage na-box'},h('div',{className:'na-grid',onScroll:clear,onMouseLeave:clear},items.map(item=>{
      const order = selected?.indexOf(item.id) ?? -1
      const caption = (item.name || '不可用，点击移除') + (item.outside?' · 已移出选择篮':'')
      return h(toggle?'button':'div',{
        key:item.id+':'+item.revision,className:'na-tile', 'aria-label':caption,
        ...(toggle?{type:'button','aria-pressed':order>=0,onClick:()=>{clear();toggle(item.id)}}:{}),
        title:caption,onMouseEnter:e=>preview(e,item.id),onMouseLeave:clear,onFocus:e=>preview(e,item.id),onBlur:clear,
      },h(Thumbnail,{libraryId,a:item}), item.kind==='video'&&h('em',null,'▶'),item.outside&&h('em',null,'固定'),order>=0&&h('b',null,order+1))
    })),a&&h('div',{className:'na-float',style:{[hover.left?'right':'left']:'51%',flexDirection:'column',border:'1px solid var(--line)',borderRadius:7}},media.includes(a.kind)&&h(Thumbnail,{key:a.id,libraryId,a}),
      h('span',null,a.name||'资产不可用，点击移除',h('br'),dim([kinds[a.kind],a.width&&a.height?`${a.width} × ${a.height}`:'',a.outside?'已移出选择篮':''].filter(Boolean).join(' · ')),text.value?.text&&'\n'+text.value.text.slice(0,240))))
  }

  function collectionSelect(info,id,update) {
    const options = collectionOptions(info?.collections)
    const missing = id && info && !options.some(o=>o[0]===id)
    return select('合集',missing?'':id||'',[['',missing?'合集已移除，请重选':'请选择合集',true],...options],collectionId=>update({collectionId}))
  }
  function CollectionPreview({config,update,refresh,error}) {
    const {libraryId,collectionId} = config
    const info = useData(libraryId+':'+refresh,signal=>action(libraryId,'info',{},signal))
    const list = useData(collectionId ? JSON.stringify([libraryId,collectionId,refresh]) : '',signal=>action(libraryId,'query',{collectionId,limit:200,sort:'name'},signal))
    return h(React.Fragment,null,
      line(collectionSelect(info.value,collectionId,update)),
      h(Grid,{libraryId,items:list.value?.items||[],problem:info.error||list.error||(offline(error)?error:''),empty:!collectionId?'请选择合集或子合集':list.value?'没有可用的直属资产':'正在读取…'}),
      list.value?.items?.length && offline(error) ? warn(error) : list.value?.total>200 ? warn('超过 200 项，请用选择篮分批导入') : row(dim(`直属资产 · ${list.value?.total??'—'} 项 · 按名称排序`)))
  }

  function Import(props) {
    return h(React.Fragment,null,
      line(select('导入方式',props.config.mode,[['fixed','指定资产'],['basket','跟随选择篮'],['collection','跟随合集']],mode=>props.update({mode}))),
      h(props.config.mode==='collection'?CollectionPreview:BasketPreview,props))
  }
  function BasketPreview({config,update,refresh,notify,error}) {
    const {libraryId,mode,ids} = config, follow = mode==='basket'
    const [revision,setRevision]=useState(0)
    useEffect(()=>{
      const onChange=e=>{if(e.detail?.libraryId===libraryId)setRevision(e.detail.revision)}
      window.addEventListener('dsh-assets:basket-changed',onChange)
      return ()=>window.removeEventListener('dsh-assets:basket-changed',onChange)
    },[libraryId])
    const list = useData(libraryId+':'+refresh+':'+revision,signal=>action(libraryId,'basket',{op:'list'},signal))
    const basket = list.value?.items || []
    const removed = follow ? [] : ids.filter(id=>!basket.some(item=>item.id===id))
    const extra = useData(list.value && removed.length ? JSON.stringify([libraryId,refresh,removed]) : '',signal=>query(libraryId,removed,signal))
    const items = follow || !list.value ? basket : fixedItems(basket,extra.value||[],ids)
    const change = next=>{
      if (next.length>200) return notify('一次最多导入 200 项，请先取消部分固定选择')
      update({ids:next})
    }
    const toggle = id=>change(ids.includes(id)?ids.filter(x=>x!==id):[...ids,id])
    const missing = extra.value && items.filter(a=>a.missing).length
    const unavailable = list.value?.unavailable
    return h(React.Fragment,null,
      line(dim(`选择篮 · ${list.value?.total??'—'} 项`),list.value?.total===0 ? button('去资产库选取',()=>openAssets(libraryId,null,notify,'all')) : button('打开选择篮',()=>openAssets(libraryId,null,notify))),
      note(extra.error),
      warn(items.length && offline(error) ? error : missing ? `${missing} 项固定资产不可用，请恢复或移除` : unavailable ? `篮中有 ${unavailable} 项暂不可用` : ''),
      h(Grid,{libraryId,items,selected:follow?null:ids,toggle:follow?null:toggle,problem:list.error||(offline(error)?error:''),empty:list.value?'在资产库中将素材加入选择篮':'正在读取选择篮…'}),
      follow ? row(dim('运行时按加入顺序读取选择篮')) : row(dim(`已选 ${ids.length} 项`),button('全选',()=>change([...new Set([...ids,...basket.map(a=>a.id)])]),!basket.length),button('取消选择',()=>update({ids:[]}),!ids.length)))
  }

  function Output({config,update,refresh,notify,result,running,status,connected,error}) {
    const {libraryId,target,folder,rootId} = config
    const prefix = typeof config.prefix==='string'?config.prefix:''
    const info = useData(libraryId+':'+refresh,signal=>action(libraryId,'info',{},signal))
    const roots = folderChoices(info.value,folder), bound = roots.find(r=>r.id===rootId)
    const folders = [...(info.value?.folders||[])].sort((a,b)=>a.localeCompare(b,'zh-CN'))
    const linked = target==='folder'
    const problem = !info.value ? '' : info.value.canvasIngestVersion!==1 ? '请重新加载新版 DSH Assets' : !linked ? '' :
      !folder ? '请选择已链接的虚拟文件夹' : !rootId ? '请选择链接目录' : !bound ? '链接已失效，请重新选择' : !bound.online ? '目录离线，请重新连接' : ''
    const saved = result?.libraryId===libraryId && Array.isArray(result.ids) ? result : null
    const preview = useData(saved?.ids.length && (!running || saved.ids.length+saved.failed===saved.total) ? JSON.stringify([libraryId,saved.ids,refresh]) : '',async signal=>{
      const ids = saved.ids.slice(0,200)
      const assets = await query(libraryId,ids,signal)
      const byId = new Map(assets.map(a=>[a.id,a]))
      return ids.map(id=>byId.get(id)).filter(Boolean)
    })
    const [draft,setDraft] = useState(prefix)
    useEffect(()=>setDraft(prefix),[prefix])
    const invalid = /[<>:"/\\|?*\x00-\x1f]/.test(draft) || draft.trim().startsWith('.')
    return h(React.Fragment,null,
      line(select('保存至',target,[['inbox','暂存箱'],['folder','指定文件夹'],['collection','指定合集']],target=>update({target}))),
      line(field('前缀',h('input',{value:draft,maxLength:120,placeholder:'自动命名','aria-label':'文件名前缀',onChange:e=>setDraft(e.target.value),
        onBlur:()=>{if(prefix!==draft)update({prefix:draft})},onKeyDown:e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)e.currentTarget.blur()}}))),
      target==='collection' && collectionSelect(info.value,config.collectionId,update),
      linked && select('虚拟文件夹',folders.includes(folder)?folder:'',[['','请选择',true],...folders.map(f=>{
        const list=folderChoices(info.value,f),disabled=!list.some(r=>r.online)
        return [f,f.replaceAll('/',' › ')+(disabled?list.length?' · 离线':' · 未链接':''),disabled]
      })],folder=>update(chooseFolder(info.value,folder))),
      linked && select('链接文件夹',bound?rootId:'',[['','请选择',true],...roots.map(r=>[r.id,r.root+(r.online?'':' · 离线'),!r.online])],rootId=>update({rootId}),!roots.length),
      h('div',{className:'na-feedback'},
        note(invalid?'前缀不能包含路径或特殊字符':error && !offline(error)?error:preview.error),
        preview.value?.length ? warn(info.error || problem || (offline(error)?error:'')) : null,
        h(Grid,{libraryId,items:preview.value||[],problem:info.error || (offline(error)?error:''),empty:problem || (running?'等待输入或正在入库…':status==='cancelled'?'本次已取消':saved?'暂无可用预览':!connected?.length?'连接图像、文本或文件端点':'运行后在此预览输出')})),
      saved ? row(dim(`已保存 ${saved.ids.length} 项 · ${saved.target}${saved.failed?' · 失败 '+saved.failed+' 项':''}`),button('在资产库中查看',()=>openAssets(libraryId,saved.ids,notify),!saved.ids.length)) :
        row(dim(target==='collection'?'原件存入暂存箱，引用加入所选合集':connected?.includes('文件') && connected.length>1?'文件口已包含全部原件，多口将分别保存':'同名自动编号，保留原件'),
          linked && info.value && !info.value.roots.some(r=>r.online) && button('管理链接目录',()=>openAssets(libraryId,null,notify,'links'))))
  }

  function View({definition,params,update:patch,Port,UI,title,notify,result,status,error,running,connected}) {
    const importing = definition.localType==='DSHAssetsImport'
    const [refresh,reload] = useState(0)
    const state = useData('state:'+refresh,signal=>request('/dsh-assets/state',signal))
    const raw = params.settings
    let config
    try { if (raw) config = JSON.parse(raw) } catch {}
    const libraries = state.value?.libraries || []
    const current = libraries.find(l=>l.id===config?.libraryId)
    const assign = libraryId=>patch({settings:JSON.stringify(importing ? {libraryId,mode:'fixed',ids:[]} : {libraryId,target:'inbox',folder:'',rootId:'',prefix:''})})
    const update = delta=>patch({settings:JSON.stringify({...config,...delta})})
    useEffect(()=>{
      if (!raw && state.value?.activeId) assign(state.value.activeId)
    },[raw,state.value?.activeId])
    const valid = current && (importing ? Array.isArray(config.ids) && ['fixed','basket','collection'].includes(config.mode) : ['inbox','folder','collection'].includes(config.target))
    const box = useRef(null)
    // The canvas zoom listener is native and runs before React's delegated wheel handler.
    useEffect(()=>{
      const root=box.current
      root.addEventListener('wheel',stop,{passive:true})
      return ()=>root.removeEventListener('wheel',stop)
    },[])
    const heading = title || definition.title || (importing?'导入资产':'输出资产')
    const issue = state.error || (state.value && !libraries.length?'请在 DSH Assets 中创建或打开资源库':raw && state.value && !valid?'原配置不可用，请重新选择资源库':'')
    const badge = running?'运行中':status==='error'?'失败':status==='done'?'完成':'资产库'
    const refreshButton = h('button',{type:'button',className:'ws-button na-refresh',title:'刷新资产库','aria-label':'刷新资产库',onClick:()=>reload(n=>n+1)},icon('reload',14))
    return h(UI?.StudioCard ?? 'section',{title:heading,icon:icon(importing?'input':'output',18),badge,active:running,actions:refreshButton,className:'nc-assets '+(importing?'na-import':'na-output')},
      h('style',null,css),
      h('div',{ref:box,className:'na-body',onKeyDown:stop,onDoubleClick:stop},
        h('div',{className:'na-ports'},definition.ports.map(p=>h(Port,{key:p.id,id:p.id}))),
        libraries.length===1 && valid ? line(icon('library',14),h('span',{className:'na-dim na-library',title:current.name},current.name)) :
          line(select('资源库',valid?current.id:'',[['','请选择资源库',true],...libraries.map(l=>[l.id,l.name])],assign)),
        valid ? h(importing?Import:Output,{key:current.id,config,update,refresh,notify,result,status,running,connected,error}) :
          h('div',{className:'na-line',style:{height:'auto',flex:1}},h(Empty,{problem:issue,message:state.value?'请选择资源库':'正在读取资源库…'})),
        importing && note((!offline(error) && error) || result?.warning)))
  }
  return View
}

const components = new WeakMap()
function AssetsNode(props) {
  const { React } = props
  if (!components.has(React)) components.set(React, createView(React))
  return React.createElement(components.get(React), props)
}
export const views = { DSHAssetsImport: AssetsNode, DSHAssetsOutput: AssetsNode }
