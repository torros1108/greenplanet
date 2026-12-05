import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyticsPage, createPageTracker } from '../lib/ga4-page-tracking.ts'
const home = 'https://greenplanet.dk/'
const route = home + 'about'
const calls = target => (target.dataLayer || []).map(args => Array.from(args))
const views = target => calls(target).filter(c => c[0] === 'event' && c[1] === 'page_view')
test('No consent, QA, private pages or preview hosts send events', () => {
  for (const [url, consent, bot] of [[home,false,false],[home+'?qa=1',true,false],[home+'admin',true,false],['https://preview.example/',true,false],[home,true,true]]) {
    const target = {}; assert.equal(createPageTracker('G-TEST').sync(target,url,'',consent,bot),false); assert.equal(target.dataLayer,undefined)
  }
})
test('Consent queues config once, explicit views on each new page, and strips private query data', () => {
  const tracker = createPageTracker('G-TEST'), target = {}
  const url = home+'?utm_source=email&token=private'
  tracker.sync(target,url,'https://example.org/?secret=1',true)
  tracker.sync(target,url,'',true)
  tracker.sync(target,route,'',true)
  assert.equal(Object.prototype.toString.call(target.dataLayer[0]), '[object Arguments]')
  assert.equal(calls(target).filter(c=>c[0]==='config').length,1)
  assert.equal(calls(target).find(c=>c[0]==='config')[2].send_page_view,false)
  assert.equal(views(target).length,2)
  assert.equal(views(target)[0][2].page_location,home+'?utm_source=email')
  assert.equal(views(target)[0][2].page_referrer,'https://example.org')
  tracker.sync(target,home+'admin','',true)
  assert.equal(target['ga-disable-G-TEST'],true)
  tracker.sync(target,route,'',false)
  assert.equal(views(target).length,2)
  tracker.sync(target,route,'',true)
  assert.equal(views(target).length,3)
  assert.equal(target['ga-disable-G-TEST'],false)
})
