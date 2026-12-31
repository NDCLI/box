import { mkdir } from 'node:fs/promises'
import { chromium } from './.preview-runtime/node_modules/playwright/index.mjs'
import { createServer } from 'vite'
import assert from 'node:assert/strict'

await mkdir('screenshots',{recursive:true})
const server = await createServer({
  server: {host:'127.0.0.1',port:4173,hmr:false},
  optimizeDeps: {entries:['preview.html']},
})
await server.listen()
let browser
const errors = []
try {
  browser = await chromium.launch({channel:'chrome',headless:true})
  for (const [theme,width,height] of [['dark',1360,740],['light',1360,740],['dark',760,480],['light',620,430]]) {
    const id = theme+'-'+width
    const page = await browser.newPage({viewport:{width,height}, reducedMotion:'reduce'})
    page.setDefaultTimeout(9000)
    page.on('pageerror',error=>{ console.error(error); errors.push(error.message) })
    page.on('console',msg=>{ if(msg.type()==='error') console.log(msg.text()) })
    const current = cls=>page.locator('.'+cls).first()
    async function capture(name) {
      await page.mouse.move(width-3,height-3)
      await page.waitForTimeout(350)
      await page.screenshot({path:'screenshots/'+id+'-'+name+'.png', animations:'disabled', timeout:7000})
      const stats = await page.evaluate(()=>{
        const root = document.getElementById('host')?.shadowRoot
        return ['toolbar','rail','stage','inspector','meta','brush-controls'].map(cls=>{
          const el = root?.querySelector('.viewer-'+cls)
          if (!el) return cls+' absent'
          const rect = el.getBoundingClientRect()
          return cls+' '+[rect.x,rect.y,rect.width,rect.height,el.scrollWidth,el.scrollHeight].map(Math.round).join(',')
        })
      })
      console.log(id,name,'x,y,width,height,scrollWidth,scrollHeight',stats)
    }
    try {
      await page.goto('http://127.0.0.1:4173/preview.html?theme='+theme)
      await page.waitForFunction(()=>[...document.querySelector('#host')?.shadowRoot?.querySelectorAll('img.viewer-image')||[]]
        .some(image=>image.complete && image.naturalWidth>0 && image.clientWidth>0))
      const toggle = current('box-toggle-btn')
      await toggle.waitFor({state:'visible'})
      await current('viewer-load-status-ready').waitFor({state:'visible'})
      await capture('view')
      if (!(await toggle.evaluate(el=>el.classList.contains('active')))) await toggle.click()
      await capture('edit')
      await current('viewer-rail').waitFor({state:'visible'})
      const stage = await current('viewer-stage').boundingBox()
      assert(stage && stage.width>230 && stage.height>160,'Canvas missing or too small')
      const panel = current('viewer-inspector')
      const collapse = current('viewer-inspector-toggle')
      if (width>800) {
        await panel.waitFor({state:'visible'})
        await collapse.click()
        await capture('collapsed')
        const wide = await current('viewer-stage').boundingBox()
        assert(wide.width>stage.width || !(await panel.isVisible()), 'Panel did not collapse')
        await collapse.click()
        await panel.waitFor({state:'visible'})
      }
      await current('viewer-object-select').click()
      assert.equal(await current('viewer-object-select').getAttribute('aria-pressed'),'true')
      await capture('selected')
      await current('viewer-object-select').click()
      await current('viewer-labels-tab').click()
      await current('viewer-label-filter-chip').click()
      await capture('labels')
      await current('viewer-label-filter-reset').click()
      await current('viewer-issues-tab').click()
      await current('viewer-issue-row').click()
      await capture('issues')
      await current('viewer-issue-row').click()
      assert.equal(await current('viewer-tool-settings').isVisible(), false)
      await current('viewer-issue-next').click()
      await page.waitForFunction(()=>document.querySelector('#host').shadowRoot.querySelector('.viewer-frame-title').textContent.trim()==='Frame 48')
      await current('viewer-issue-resolved').click()
      assert.equal(await current('viewer-issue-row').count(), 0)
      assert.equal(await current('viewer-issue-next').isDisabled(), true)
      await current('viewer-issue-prev').click()
      await page.waitForFunction(()=>document.querySelector('#host').shadowRoot.querySelector('.viewer-frame-title').textContent.trim()==='Frame 34')
      await current('viewer-issue-resolved').click()
      await current('viewer-objects-tab').click()
      await current('viewer-mask-brush-btn').click()
      await capture('mask')
      await current('viewer-brush-controls').waitFor({state:'visible'})
      const tools = await current('viewer-mask-floating-toolbar').boundingBox()
      const notice = await current('copy-box-notice').boundingBox()
      const inspector = await panel.boundingBox()
      assert(tools.x + tools.width <= inspector.x + 1, 'Inspector hides mask tools')
      if (notice) assert(notice.x + notice.width <= inspector.x + 1, 'Inspector hides notice')
      if (notice) assert(tools.y + tools.height <= notice.y,'Mask notice overlaps mask controls')
      await current('viewer-mask-ft-btn.is-done').click()
      await page.keyboard.press('Control+f')
      const search = current('viewer-search-input')
      await search.fill('46')
      await page.keyboard.press('Enter')
      await page.waitForFunction(()=>document.querySelector('#host').shadowRoot.querySelector('.viewer-frame-title').textContent.trim()==='Frame 46')
      await current('viewer-load-status-ready').waitFor({state:'visible'})
      assert.equal(await current('viewer-frame-slider').inputValue(), '46')
      await current('viewer-issues-tab').click()
      assert.equal(await current('viewer-issue-row').count(),0)
      await current('viewer-issue-visibility').click()
      await current('viewer-issue-visibility').click()
      await capture('empty-issues')
      await panel.screenshot({path:'screenshots/'+id+'-sidebar.png'})
    } catch (error) {
      errors.push(id+' '+error.message)
      console.error(error)
      await capture('failure').catch(console.error)
    } finally {
      await page.close()
    }
  }
} finally {
  await browser?.close()
  await server.close()
}
assert.deepEqual(errors,[])
