const assert = require('node:assert/strict')
const { client, buildFunction } = require('./harness.cjs')

// The context menu uses actual rendered dimensions within the unscaled shell.
const position = buildFunction(client, 'contextPosition', {})
assert.deepEqual(position(30, 40, 222, 318, 960, 600), { left: 30, top: 40 })
assert.deepEqual(position(910, 550, 222, 318, 960, 600), { left: 688, top: 232 })
for (const [w, h] of [[240, 160], [480, 270], [1280, 820]]) {
  const width = Math.min(222, w - 12)
  const height = Math.min(390, h - 12)
  for (const x of [-12, 0, 120, w - 1, w + 12]) {
    for (const y of [-20, 0, 92, h - 1, h + 20]) {
      const p = position(x, y, width, height, w, h)
      assert(p.left >= 6 && p.left + width <= w - 6)
      assert(p.top >= 6 && p.top + height <= h - 6)
    }
  }
}

// Library previews keep their row alignment until they would cross a visible edge.
const boundsOf = buildFunction(client, 'nodePreviewBounds', {})
const previewAt = buildFunction(client, 'nodePreviewPlacement', {})
const panel = boundsOf({ left: 70, top: 30, width: 900, height: 640 }, 1200, 800)
assert.deepEqual(previewAt(panel, { left: 20, right: 180, top: 125 }, 196, 100), { left: 188, top: 125, scale: 1 })
assert.deepEqual(previewAt(panel, { left: 20, right: 180, top: 606 }, 196, 220), { left: 188, top: 412, scale: 1 })
assert.equal(previewAt(panel, { left: 750, right: 880, top: 100 }, 196, 160).left, 546)
const cropped = boundsOf({ left: -15, top: -20, width: 680, height: 500 }, 380, 270)
assert.deepEqual(cropped, { left: 23, top: 28, width: 364, height: 254 })
const narrow = { left: 8, top: 8, width: 296, height: 420 }
assert.equal(previewAt(narrow, { left: 16, right: 185, top: 350, bottom: 380 }, 196, 160).top, 182)
assert.equal(previewAt(narrow, { left: 16, right: 185, top: 30, bottom: 60 }, 196, 160).top, 68)
for (const bounds of [panel, cropped, boundsOf({left: 0, top: 0, width: 140, height: 110}, 300, 200)]) {
  for (const top of [-50, 0, 120, 620]) for (const h of [35, 200, 580]) {
    const p = previewAt(bounds, { left: 10, right: 182, top }, 196, h)
    assert(p.scale > 0 && p.scale <= 1)
    assert(p.left >= bounds.left && p.left + 196 * p.scale <= bounds.left + bounds.width + 1e-6)
    assert(p.top >= bounds.top && p.top + h * p.scale <= bounds.top + bounds.height + 1e-6)
  }
}

// A clickable save indicator cannot inherit absolute placement/pointer-events from a badge.
const status = client.slice(client.indexOf("key: 'save-state'"), client.indexOf("key: 'missing-types'"))
assert.match(status, /onClick: saveIssue \? saveWorkflowAs : saveWorkflow/)
assert.doesNotMatch(status, /S\.workflowState|pointerEvents: 'none'/)
assert.match(client, /className: 'nc-properties'/)
assert.match(client, /event\.target\.closest\?\.\('\.nc-actions, \.nc-properties'\)/)
assert.match(client, /const PORT_H = 20\b/)
assert.match(client, /const HEADER_H = 30\b/)
assert.match(client, /apiVersion: 2,/)
assert.doesNotMatch(client, /\.nc-av-|\.nc-hover-card-|--das-|\.das\s|@local\/dsh-assets/)
console.log('Canvas UI: context placement, save indicator, scroll ownership and core boundaries passed')
