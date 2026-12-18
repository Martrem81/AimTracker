import {chromium} from 'playwright'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {readdirSync,existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
const env=process.env, base='http://127.0.0.1:18971', cwd=env.AIM_APP
assert.ok(env.AIM_FIXTURE && env.AIMTRACKER_KOVAAKS_ROOTS && env.AIMTRACKER_STOP_ON_EOF)
let app,browser
async function start(){
 const now=performance.now()
 const portable=existsSync(resolve(cwd,'runtime/python.exe'))
 app=portable?spawn('cmd.exe',['/d','/c','.\\Start_AimTracker.bat'],{cwd,windowsHide:true}):spawn(env.AIM_PYTHON,['-I','-B','launch.py'],{cwd,windowsHide:true})
 let output=''
 app.stdout.on('data',b=>output+=b);app.stderr.on('data',b=>output+=b)
 for(let i=0;i<240;i++){
  if(app.exitCode!==null)throw Error(output)
  if(output.includes('Ctrl+C')){console.log('startup ms',Math.round(performance.now()-now));return}
  await wait(100)
 }
 throw Error(output)
}
async function stop(){
 if(app?.exitCode===null){const end=once(app,'exit');app.stdin.end();assert.equal((await end)[0],0)}
}
try{
 await start()
 browser=await chromium.launch()
 const ctx=await browser.newContext({locale:'en-US',timezoneId:'America/Mexico_City',viewport:{width:1440,height:960},serviceWorkers:'block'})
 let count=0
 const errors=[]
 await ctx.route('**/*',route=>{
  if(new URL(route.request().url()).origin===base){count++;return route.continue()}
  errors.push('external');return route.abort()
 })
 const p=await ctx.newPage()
 p.setDefaultTimeout(5500)
 p.on('pageerror',e=>errors.push(e.message))
 p.on('dialog',d=>d.accept())
 const id=k=>p.getByTestId(k),btn=n=>p.getByRole('button',{name:n,exact:true}),click=n=>btn(n).click()
 const shot=async name=>{
  await p.evaluate(()=>document.fonts.ready)
  await wait(150)
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name)
  if(env.AIM_SHOTS)await p.screenshot({path:resolve(env.AIM_SHOTS,name+'.png'),fullPage:true})
 }
 await p.goto(base)
 await id('alias').waitFor()
 await shot('welcome')
 await click('Try demo')
 await p.locator('.ai-chart').waitFor()
 await shot('progress-en')
 const report=p.waitForEvent('download')
 await click('Download 7-day report')
 assert.ok((await report).suggestedFilename().endsWith('.txt'))
 await p.getByLabel('Compare player').selectOption({index:1})
 await p.getByText(/No shared scenario/).waitFor()
 await click('Training')
 await id('mech-summary-cards').waitFor()
 assert.equal(await p.locator('[data-testid^="mech-team-row-"]').count(),5)
 await id('mech-tab-daily').click()
 await id('mech-daily-table').waitFor()
 await id('mech-tab-calendar').click()
 await p.locator('.tools select').selectOption('es')
 await shot('calendar-es')
 await click('Progreso')
 await p.locator('.ai-chart').waitFor()
 await shot('progress-es')
 await p.locator('.theme').click()
 for(const width of [1366,1920,390]){
  await p.setViewportSize({width,height:850})
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'overflow '+width)
 }
 await p.setViewportSize({width:1440,height:960})
 await click('Salir de la demo')
 await p.locator('.tools select').selectOption('en')
 await id('alias').fill('Nova Fixture')
 await id('start').click()
 await click('Import results')
 const files=['stats','performances'].flatMap(folder=>{
  const dir=resolve(env.AIM_FIXTURE,folder)
  return readdirSync(dir).map(f=>resolve(dir,f))
 })
 await id('mech-import-files').setInputFiles(files)
 await id('mech-notice').waitFor()
 console.log('files',await id('mech-notice').innerText())
 await id('root').fill(env.AIM_FIXTURE)
 const scanned=p.waitForResponse(r=>r.url().endsWith('/scan-local'))
 await id('mech-scan-local').click()
 assert.equal((await scanned).status(),200)
 await id('mech-tab-routines').click()
 await id('mech-routine-new').click()
 await id('mech-builder-name').fill('Focus 01')
 await id('mech-new-scenario-name').fill('Synthetic Switch')
 await id('mech-new-scenario-add').click()
 await id('mech-builder-save').click()
 await id('mech-routines-list').getByText('Focus 01',{exact:true}).first().waitFor()
 await click('Settings')
 const exportFile=async name=>{const pending=p.waitForEvent('download');await click(name);return (await pending).path()}
 const file=await exportFile('JSON')
 const {readFileSync}=await import('node:fs')
 const saved=JSON.parse(readFileSync(file)).data.workspace
 assert.equal(saved.profiles.length,1);assert.equal(saved.attempts.length,1);assert.equal(saved.routines.length,1)
 assert.match(readFileSync(await exportFile('CSV'),'utf8'),/Nova Fixture/)
 const upload=p.locator('.file input')
 await upload.setInputFiles({name:'bad.json',mimeType:'application/json',buffer:Buffer.from('{}')})
 await p.getByText(/No valid backup/).waitFor()
 await click('Try demo');await click('Exit demo')
 await click('Training')
 await id('mech-link-alias').fill('Temp Fixture')
 await id('mech-link-submit').click()
 await click('Settings')
 assert.equal(JSON.parse(readFileSync(await exportFile('JSON'))).data.workspace.profiles.length,2)
 await upload.setInputFiles(file)
 await p.locator('.ai-chart').waitFor()
 await p.goto('about:blank');await stop();await start()
 await p.goto(base)
 await p.locator('.ai-chart').waitFor()
 await click('Settings')
 assert.deepEqual(JSON.parse(readFileSync(await exportFile('JSON'))).data.workspace,saved)
 const stale=await ctx.newPage()
 await stale.goto(base)
 await stale.locator('.ai-chart').waitFor();await click('Progress')
 await click('Import results')
 const cursors=[]
 await p.route('**/api/mechanical/received?*',route=>{
  const cursor=Number(new URL(route.request().url()).searchParams.get('afterRowId'))
  cursors.push(cursor)
  return route.fulfill({json:{attempts:[{sourceKey:'remote-'+cursor,scenarioName:'Remote drill',scenarioHash:'revision1',challengeStartUtcMs:1782952400000+cursor*60000,score:321+cursor,source:'csv+perf',confidence:'confirmed',eligible:true}],nextAfterRowId:cursor+1,hasMore:cursor===0}})
 })
 await p.route('**/api/mechanical/devices',route=>route.fulfill({json:{devices:[]}}))
 await p.route('**/api/mechanical/batches?*',route=>route.fulfill({json:{batches:[]}}))
 await id('mech-pull-received').click()
 await id('mech-notice').waitFor()
 assert.deepEqual(cursors,[0,1])
 await click('Settings')
 const merged=JSON.parse(readFileSync(await exportFile('JSON'))).data.workspace
 assert.equal(merged.attempts.length,3)
 await stale.getByRole('button',{name:'Settings'}).click()
 await stale.locator('.panel select').selectOption('coach')
 await stale.getByRole('alert').waitFor()
 await stale.close()
 await p.reload()
 await click('Settings')
 assert.equal(JSON.parse(readFileSync(await exportFile('JSON'))).data.workspace.attempts.length,3)
 await p.locator('.panel select').selectOption('coach')
 await p.getByText('Saving…',{exact:false}).waitFor({state:'hidden'})
 await p.reload()
 await id('mech-summary-cards').waitFor()
 await click('Settings')
 await click('Use pre-restore copy')
 await p.locator('.ai-chart').waitFor()
 await click('Settings')
 assert.equal(JSON.parse(readFileSync(await exportFile('JSON'))).data.workspace.profiles.length,2)
 console.log('PASS coach home and pre-restore recovery')
 console.log('PASS paginated receiver, stale writer rejected without data loss')
 assert.deepEqual(errors,[])
 console.log('PASS demo, EN/ES, profiles, CSV + PERF, duplicate, routine, CSV, JSON, corruption, restore, restart',browser.version(),count,'local requests, zero external')
}finally{await browser?.close();await stop()}
