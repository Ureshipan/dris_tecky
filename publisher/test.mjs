import { test } from "node:test"
import assert from "node:assert/strict"
import { fork, execFileSync } from "node:child_process"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { once } from "node:events"

test("publish atomically, keep the old release on failure, restore offline", {timeout:180000}, async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),"publisher-test-"))
  const source=path.join(dir,"source")
  const content=path.join(source,"content")
  const port=Number(process.env.TEST_PORT || 19642)
  const base="http://127.0.0.1:"+port
  const git=(...args)=>execFileSync("git",args,{cwd:source,encoding:"utf8"}).trim()
  await mkdir(content,{recursive:true})
  git("init","-q","-b","notes")
  async function commit(text){
    await writeFile(path.join(content,"index.md"),text)
    git("add",".")
    git("-c","user.name=Publisher","-c","user.email=publisher@example.invalid","commit","-qm","test")
    return git("rev-parse","HEAD")
  }
  async function until(fn){
    for(let i=0;i<240;i++){
      try{if(await fn())return}catch{}
      await wait(250)
    }
    assert.fail("timeout")
  }
  function start(){
    return fork("publisher/server.mjs",[],{
      env:{...process.env,WIKI_SOURCE:source,WIKI_DATA:dir,WIKI_ENGINE:"test",PORT:String(port),WIKI_HOST:"127.0.0.1",WIKI_POLL_MS:"10000"}
    })
  }
  let server
  t.after(async()=>{
    server?.kill()
    await rm(dir,{recursive:true,force:true})
  })
  const first=await commit("ALPHA")
  server=start()
  const status=async()=>await (await fetch(base+"/_release.json")).json()
  await until(async()=>(await status()).sha===first)
  assert.equal((await fetch(base+"/readyz")).status,200)
  assert.equal((await fetch(base+"/",{method:"POST"})).status,405)
  const next=await commit("BRAVO")
  let reads=0
  for(let i=0;i<300;i++){
    const response=await fetch(base)
    assert.equal(response.status,200)
    const page=await response.text()
    assert.match(page,/ALPHA|BRAVO/)
    reads++
    if((await status()).sha===next) break
    await wait(100)
  }
  assert.equal((await status()).sha,next)
  console.log("Continuous reads:",reads)
  await writeFile(path.join(content,"bad.html"),"bad")
  const bad=await commit("UNPUBLISHED")
  await until(async()=>(await status()).failed===bad)
  assert.match(await (await fetch(base)).text(),/BRAVO/)
  const exit=once(server,"exit")
  server.kill()
  await exit
  await rm(source,{recursive:true})
  server=start()
  await until(async()=>(await status()).sha===next)
  assert.match(await (await fetch(base)).text(),/BRAVO/)
})
