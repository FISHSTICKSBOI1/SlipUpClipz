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

test('Cloud pilot requires an enrolled development subject, audience, Native client, scope and permission',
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
    assert.equal(await policy.authenticate(await jwt({permissions:undefined})),null,
      'a token with the required scope must also include the permission')
    for (const claims of [
      {aud:'urn:other:rewards'}, {aud:clientId}, {iss:'https://wrong.invalid/'}, {sub:'auth0|other'},
      {sub:'google-oauth2|pilotA'}, {azp:'differentCloudClient'}, {scope:'read:only'},
      {permissions:[]}, {permissions:['read:only']}, {permissions:'cloud-ai:generate'},
      {gty:'client-credentials'}, {iat:now+1}, {exp:now-1}, {exp:now+901},
    ]) assert.equal(await policy.authenticate(await jwt(claims)),null)
    assert.equal(await policy.authenticate(await jwt({}, {jku:'https://wrong.invalid/jwks'})),null)
    assert.equal(await policy.authenticate('bad-token'),null)
  })

test('interactive pilot exchange requires PKCE, the exact callback, and matching verified ID and API subjects',
  {skip:!josePath}, async () => {
    const {complete} = require('../../tools/desktop-cloud-preview/pilot-auth0-rehearsal.cjs')
    const jose = await import(pathToFileURL(josePath).href)
    const {publicKey,privateKey} = await jose.generateKeyPair('RS256',{extractable:true})
    const key = await jose.exportJWK(publicKey)
    key.kid = 'pilot-exchange-fixture'
    const jwks = {keys:[key]}, keys = jose.createLocalJWKSet(jwks)
    const clientId = 'syntheticCloudNativeClient', subjects = ['auth0|pilotA','auth0|pilotB']
    const policy = await createAuth0PilotVerifier({clientId,subjects,jwks,jose})
    const now = Math.floor(Date.now()/1000)
    const nonce = 'a'.repeat(43), verifier = 'b'.repeat(43), code = 'synthetic-code'
    const sign = claims => new jose.SignJWT({iss:issuer,iat:now-1,exp:now+60,...claims})
      .setProtectedHeader({alg:'RS256',typ:'JWT',kid:key.kid}).sign(privateKey)
    async function attempt({ id = {}, access = {}, extra = {} } = {}) {
      const id_token = await sign({aud:clientId,sub:subjects[0],nonce,...id})
      const access_token = await sign({aud:audience,sub:subjects[0],azp:clientId,scope,permissions:[scope],...access})
      return complete({clientId,subjects,keys,jose,policy,nonce,verifier,code,async send(url,options) {
        assert.equal(url.href,issuer+'oauth/token')
        assert.equal(options.redirect,'error')
        assert.deepEqual(Object.fromEntries(options.body),{grant_type:'authorization_code', client_id:clientId,
          code,code_verifier:verifier,redirect_uri:'http://127.0.0.1:54322/auth/callback'})
        return Response.json({id_token,access_token,token_type:'Bearer',...extra})
      }})
    }
    await attempt()
    for (const changes of [{id:{nonce:'c'.repeat(43)}},{id:{aud:'other-client'}},{id:{exp:now-1}},
      {access:{sub:subjects[1]}},{access:{permissions:[]}},{extra:{refresh_token:'test-only'}}]) {
      await assert.rejects(attempt(changes))
    }
  })
