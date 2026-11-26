'use strict'
const {test} = require('node:test')
const assert = require('node:assert/strict')
const {pathToFileURL} = require('node:url')
const {createRequire} = require('node:module')
const {join} = require('node:path')
const {issuer,audience,scope,createAuth0PilotVerifier,readPilotJwks} =
  require('../../netlify/lib/cloud-ai/pilot-auth.cjs')
let josePath
try {
  const directory = process.env.CLOUD_AI_PILOT_DEPENDENCIES ?? join(__dirname,'../../netlify/lib/cloud-ai')
  josePath = createRequire(join(directory,'package.json')).resolve('jose')
} catch { /* Run with the pinned pilot dependencies installed. */ }

test('Cloud pilot accepts only enrolled development subjects, audience, Native client and scope',
  {skip:!josePath},async () => {
    const jose = await import(pathToFileURL(josePath).href)
    const clientId = 'syntheticCloudNativeClient'
    const {publicKey,privateKey} = await jose.generateKeyPair('RS256',{extractable:true})
    const key = await jose.exportJWK(publicKey)
    key.kid = 'local-pilot-test'
    const now = Math.floor(Date.now()/1000)
    const jwks = {keys:[key]}
    assert.deepEqual(await readPilotJwks(async (url,options) => {
      assert.equal(url.href,issuer+'.well-known/jwks.json')
      assert.equal(options.redirect,'error')
      return Response.json(jwks)
    }), jwks)
    const policy = await createAuth0PilotVerifier({clientId,subjects:['auth0|pilotA','auth0|pilotB'],jwks,jose,
      now:()=>now*1000})
    const jwt = (claims={}, header={}) => new jose.SignJWT({
      iss:issuer,aud:audience,sub:'auth0|pilotA',iat:now-1,exp:now+60,azp:clientId,scope,permissions:[scope],...claims,
    }).setProtectedHeader({alg:'RS256',kid:key.kid,typ:'JWT',...header}).sign(privateKey)
    const accepted=await policy.authenticate(await jwt())
    assert.equal(accepted.subject,policy.accounts[0])
    assert.equal((await policy.authenticate(await jwt({sub:'auth0|pilotB'}))).subject,policy.accounts[1])
    for (const claims of [
      {aud:'urn:other:rewards'}, {aud:clientId}, {iss:'https://wrong.invalid/'}, {sub:'auth0|other'},
      {sub:'google-oauth2|pilotA'}, {azp:'differentCloudClient'}, {scope:'read:only'},
      {permissions:undefined}, {permissions:[]}, {permissions:'cloud-ai:generate'},
      {gty:'client-credentials'}, {iat:now+1}, {exp:now-1}, {exp:now+901},
    ]) assert.equal(await policy.authenticate(await jwt(claims)),null)
    assert.equal(await policy.authenticate(await jwt({}, {jku:'https://wrong.invalid/jwks'})),null)
    assert.equal(await policy.authenticate('bad-token'),null)
  })
