const test = require('node:test')
const assert = require('node:assert/strict')
const { client, buildFunction } = require('./harness.cjs')

function rect() {
  const attributes = Object.create(null)
  return {
    attributes,
    setAttribute(name, value) { attributes[name] = value },
  }
}

function dragHarness(nodes) {
  const miniNodesRef = {current:new Map(nodes.map(node => [node.id, rect()]))}
  const miniGeomRef = {current:{ox:10,oy:12,scale:0.5}}
  const paint = buildFunction(client, 'paintMinimapNodePosition', {miniNodesRef,miniGeomRef})
  const drag = buildFunction(client, 'dragSelectionTo', {
    graphLayerRef:{current:null},
    miniNodesRef,
    miniGeomRef,
    graphRef:{current:{nodes,links:[]}},
    drawnHeights:new Map(),
    portAnchor:()=>null,
    linkPath:()=>'',
    paintMinimapNodePosition:paint,
  })
  const restore = buildFunction(client, 'restoreNodeDrag', {paintMinimapNodePosition:paint,linkPath:()=>''})
  return {miniNodesRef,miniGeomRef,paint,drag,restore}
}

test('node drag updates minimap coordinates with the same graph-space offset', () => {
  const nodes = [{id:'A',x:100,y:50,w:120,h:80},{id:'B',x:300,y:150,w:120,h:80}]
  const harness = dragHarness(nodes)
  const session = {
    ids:['A','B'],
    starts:new Map([['A',{x:100,y:50}],['B',{x:300,y:150}]]),
  }
  harness.drag(session,40,-20)
  assert.equal(harness.miniNodesRef.current.get('A').attributes.x,'80')
  assert.equal(harness.miniNodesRef.current.get('A').attributes.y,'27')
  assert.equal(harness.miniNodesRef.current.get('B').attributes.x,'180')
  assert.equal(harness.miniNodesRef.current.get('B').attributes.y,'77')
})

test('cancelled node drags restore minimap rectangles to their original positions', () => {
  const nodes = [{id:'A',x:100,y:50,w:120,h:80}]
  const harness = dragHarness(nodes)
  const session = {ids:['A'],starts:new Map([['A',{x:100,y:50}]])}
  harness.drag(session,40,-20)
  harness.restore(session)
  assert.equal(harness.miniNodesRef.current.get('A').attributes.x,'60')
  assert.equal(harness.miniNodesRef.current.get('A').attributes.y,'37')
})

test('minimap refs are registered and removed with their SVG node rectangles', () => {
  assert.match(client,/miniNodesRef\.current\.set\(node\.id, element\)/)
  assert.match(client,/miniNodesRef\.current\.delete\(node\.id\)/)
})

test('an absent minimap rect or geometry is a safe no-op', () => {
  const miniNodesRef = {current:new Map([['A',rect()]])}
  const miniGeomRef = {current:null}
  const paint = buildFunction(client, 'paintMinimapNodePosition', {miniNodesRef,miniGeomRef})
  paint('A',100,50)
  paint('missing',100,50)
  assert.equal(Object.keys(miniNodesRef.current.get('A').attributes).length,0)
})
