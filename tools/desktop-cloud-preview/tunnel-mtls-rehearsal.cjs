'use strict'

const { PilotConfigError, pilotSetting } = require('../../netlify/lib/cloud-ai/pilot-config.cjs')
const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { createHash, randomBytes, randomUUID, X509Certificate } = require('node:crypto')
const { mkdtempSync, readFileSync, realpathSync, rmSync } = require('node:fs')
const { request } = require('node:https')
const { createConnection, createServer } = require('node:net')
const { dirname, join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { once } = require('node:events')
const { createWorkerTlsServer, createWorkerTlsTransport } = require('../../netlify/lib/cloud-ai/provider/worker-tls.cjs')

const callback = '/internal/cloud-ai/pilot/assignment'
const root = join(process.env.LOCALAPPDATA, 'SlipUpClipzDev', 'cloud-ai-pilot-control')

function http(url, options) {
  return new Promise((resolve, reject) => {
    const req = request(url, { ...options, agent: false, rejectUnauthorized: true,
      signal: AbortSignal.timeout(5000) }, res => {
      res.resume()
      resolve(res.statusCode)
    })
    req.once('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode) })
    req.once('error', reject)
    req.end()
  })
}

async function main() {
  const live = process.argv[2] !== '--check'
  const config = live ? JSON.parse(readFileSync(0, 'utf8')) : {}
  if (live && (config.hostname !== pilotSetting('workerHost')
    || !/^[a-f0-9]{32}\.access$/i.test(config.clientId)
    || !/^[a-f0-9]{64}$/i.test(config.clientSecret))) throw Error()
  const privateRoot = realpathSync(root)
  const temporary = realpathSync(mkdtempSync(join(privateRoot, 'mtls-rehearsal-')))
  if (dirname(temporary) !== privateRoot) throw Error()
  const openssl = 'C:/Program Files/Git/usr/bin/openssl.exe'
  function cert(name, extension) {
    execFileSync(openssl, ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
      '-nodes','-days','1','-subj','/CN='+name,'-addext',extension,
      '-keyout',name+'.key','-out',name+'.pem'], { cwd:temporary,stdio:'ignore',windowsHide:true,timeout:6000 })
    return { cert:readFileSync(join(temporary,name+'.pem')), key:readFileSync(join(temporary,name+'.key')) }
  }
  let tls, relay, connector
  const sockets = new Set()
  try {
    const origin = cert('server','subjectAltName=IP:127.0.0.1')
    const worker = cert('worker','extendedKeyUsage=clientAuth')
    const pin = createHash('sha256').update(new X509Certificate(worker.cert).raw).digest('hex')
    const workerRecord = { id:randomUUID(), hostGeneration:randomUUID(), key:randomBytes(32),
      expiresAt:Date.now()+120000, revoked:false }
    let calls = 0, connections = 0
    tls = createWorkerTlsServer({ tls:{...origin,ca:worker.cert},
      lookup:key=>key === pin ? workerRecord : null,
      clientKey:randomBytes(32), verifyTermination:async()=>false,
      repository:{ apply() { throw Error() } }, pilot:{
        authorizeUpload() { throw Error() },
        handleWorker({ operation, worker:peer }) {
          assert.equal(operation,'assignment')
          assert.equal(peer.credentialPin,pin)
          calls++
          return null
        },
      },
    }).server
    tls.on('connection',()=>connections++)
    await once(tls.listen(live?45485:0,'127.0.0.1'),'listening')
    let port = 45487
    if (live) {
      const direct = await http('https://'+config.hostname+'/', { headers:{
        Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13',
        'Sec-WebSocket-Key':randomBytes(16).toString('base64'),
      } })
      assert([401,403].includes(direct) && connections === 0)
      console.log('PASS Cloudflare rejected an anonymous upgrade before it reached the origin')
      const env = Object.fromEntries(['SystemRoot','WINDIR','PATH','TEMP','TMP']
        .filter(name=>process.env[name]).map(name=>[name,process.env[name]]))
      env.TUNNEL_SERVICE_TOKEN_ID=config.clientId
      env.TUNNEL_SERVICE_TOKEN_SECRET=config.clientSecret
      connector = spawn(join(root,'cloudflared-2026.11.2.exe'), ['access','tcp','--hostname',config.hostname,
        '--url','127.0.0.1:'+port], {env,stdio:'ignore',windowsHide:true})
      delete env.TUNNEL_SERVICE_TOKEN_ID
      delete env.TUNNEL_SERVICE_TOKEN_SECRET
      config.clientId = config.clientSecret = null
      await once(connector,'spawn')
    } else {
      relay = createServer(peer=>{
        let upstream = createConnection(tls.address().port,'127.0.0.1')
        for (const socket of [peer,upstream]) { sockets.add(socket); socket.on('error',()=>{}); socket.on('close',()=>sockets.delete(socket)) }
        peer.on('close',()=>upstream.destroy())
        upstream.on('close',()=>peer.destroy())
        peer.pipe(upstream).pipe(peer)
      })
      await once(relay.listen(0,'127.0.0.1'),'listening')
      port = relay.address().port
    }
    const url='https://127.0.0.1:'+port
    const transport=createWorkerTlsTransport({ origin:url,tls:{...worker,ca:origin.cert} })
    let result, connected = false
    for (let attempt=0;attempt<4&&!connected;attempt++){
      if (connector?.exitCode != null) throw Error()
      try { result = await transport.pilot('assignment'); connected=true }
      catch { if (attempt === 3) throw Error(); await delay(500) }
    }
    assert.equal(result,null)
    assert.equal(calls,1)
    console.log('PASS trusted worker mTLS reached the exact origin pin through raw TCP')
    await assert.rejects(http(url+callback,{ca:origin.cert,method:'POST'}))
    assert.equal(calls,1)
    console.log('PASS origin rejected a client without a certificate')
    workerRecord.revoked = true
    await assert.rejects(transport.pilot('assignment'),{code:'controller_authentication'})
    assert.equal(calls,1)
    console.log('PASS origin rejected the revoked worker certificate')
  } finally {
    if (connector && connector.exitCode === null) connector.kill()
    for (const socket of sockets) socket.destroy()
    for (const server of [relay,tls]) if (server?.listening) await new Promise(resolve=>server.close(resolve))
    if (dirname(realpathSync(temporary)) === privateRoot) rmSync(temporary,{recursive:true,force:true,maxRetries:2})
  }
}

main().catch(error => {
  console.error(error instanceof PilotConfigError ? error.message
    : 'FAIL tunnel mTLS rehearsal. Credentials and raw connection diagnostics were omitted.')
  process.exitCode = 1
})
