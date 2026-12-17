'use strict'

const {test} = require('node:test')
const assert = require('node:assert/strict')
const {observeRunpodPod} = require('../../netlify/lib/cloud-ai/provider/runpod-observation.cjs')

test('RunPod v2 observations cannot become permanent termination evidence', async () => {
  const fixture = {id:'pod_abc123',name:'synthetic-01',cloud:'SECURE'}
  const observe = reply => observeRunpodPod({podId:fixture.id,name:fixture.name,token:'synthetic-token',
    request:async (url, options) => {
      assert.equal(url,'https://api.runpod.io/v2/pods/pod_abc123')
      assert.equal(options.redirect,'error')
      assert.equal(options.headers.authorization,'Bearer synthetic-token')
      return reply()
    }})
  for (const status of ['PROVISIONING','STARTING','RUNNING','EXITED','ERROR','TERMINATED']) {
    assert.deepEqual(await observe(() => Response.json({...fixture,status})),
      {podId:fixture.id,observation:status.toLowerCase()})
  }
  assert.equal((await observe(() => new Response(null,{status:404}))).observation,'not_found')
  for (const status of [204,403,429,500]) {
    assert.equal((await observe(() => new Response(null,{status}))).observation,'unknown')
  }
  assert.equal((await observe(() => Response.json({...fixture,id:'another',status:'TERMINATED'}))).observation,'unknown')
  assert.equal((await observe(() => Response.json({...fixture,status:'TERMINATED',cloud:'COMMUNITY'}))).observation,'unknown')
  assert.equal((await observe(() => {throw Error('transport interrupted')})).observation,'unknown')
})
