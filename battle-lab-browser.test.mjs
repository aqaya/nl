import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import tools from './wechat/miniprogram/tools/lab.js';
import {battleServer} from './battle-server.mjs';
const require=createRequire(import.meta.url);
let chromium;for(const pkg of [process.env.PLAYWRIGHT_CORE,'playwright-core'].filter(Boolean))try{({chromium}=require(pkg));break;}catch(e){if(e.code!=='MODULE_NOT_FOUND')throw e;}
test('desktop embeds the ten original offline calculators from the native package',()=>{
  execFileSync(process.execPath,['wechat/build-lab.mjs','--check'],{cwd:new URL('.',import.meta.url)});
  assert.equal(new Set(tools.map(t=>t.id)).size,10);
});
test('desktop lab: switch all ten examples, edit, calculate, reject bad inputs and reset without network', {skip:!chromium && 'Install playwright-core'},async t=>{
  const courseDir=await mkdtemp(join(tmpdir(),'lab-ui-'));t.after(()=>rm(courseDir,{recursive:true,force:true}));
  const server=battleServer({courseDir,client:{getSession:async()=>({status:'disconnected'})}});await new Promise(ok=>server.listen(0,'127.0.0.1',ok));t.after(()=>server.close());
  const browser=await chromium.launch(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{channel:'chrome'});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:780}}), errors=[],posts=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);page.on('request',r=>{if(r.method()==='POST')posts.push(r.url());});
  await page.getByRole('tab',{name:'工具箱',exact:true}).click();await page.click('#openPokerLab');
  const dialog=page.locator('#pokerLab'), result=dialog.locator('#labResult');
  for(const def of tools){
    await page.selectOption('#labTool',def.id);const values=Object.fromEntries(def.fields.map(([k,,v])=>[k,v]));
    assert.deepEqual(await result.locator('p').allTextContents(),def.run(values));assert.equal(await page.locator('#labAssumption').textContent(),def.assumption);
    const input=page.locator('#labFields input').first();await input.fill('不是数字');assert.match(await result.innerText(),/重新计算/);
    await dialog.getByRole('button',{name:'计算',exact:true}).click();assert.equal(await result.getAttribute('data-error'),'true');
    await page.click('#labReset');assert.equal(await input.inputValue(),def.fields[0][2]);assert.deepEqual(await result.locator('p').allTextContents(),def.run(values));
    assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  }
  await page.keyboard.press('Escape');assert.equal(await dialog.isVisible(),false);assert.deepEqual(errors,[]);assert.deepEqual(posts,[]);
});
