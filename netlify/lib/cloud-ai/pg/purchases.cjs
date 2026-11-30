'use strict'
const { createHash,randomUUID }=require('node:crypto')
const { fail,identifier }=require('../domain.cjs')
const fields=['vendor','environment','applicationId','purchaseLineId','eventId','productId','currency']
function validate(r,additionalVendor){
  if(!r||r.status!=='paid'||(!['stripe','microsoft-store'].includes(r.vendor)&&
    !(additionalVendor&&r.vendor===additionalVendor&&r.environment==='test'))||!['test','sandbox','live'].includes(r.environment)||
    fields.some(k=>typeof r[k]!=='string'||!r[k]||r[k].length>200)||!Number.isSafeInteger(r.quantity)||r.quantity<1||r.quantity>2147483647||!Number.isSafeInteger(r.amountMinor)||r.amountMinor<0)fail('invalid_purchase')
  identifier(r.owner)
}
function purchaseOperations({tx,one,account,number,date,creditIntake,emitEvent,additionalGrantSource}){
  const reversalPolicy=creditIntake?.reversalPolicy ?? 'debt'
  if(!['debt','clamp'].includes(reversalPolicy))throw new Error('invalid_credit_intake_configuration')
  const line=r=>[r.vendor,r.environment,r.applicationId,r.purchaseLineId]
  const key=r=>JSON.stringify(line(r))
  async function lock(c,r){await c.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',[key(r)]);return account(c,r.owner)}
  async function applyReversals(c,p,at){
    const reversals=(await c.query(`SELECT r.* FROM cloud_ai.purchase_reversals r LEFT JOIN cloud_ai.reversal_applications a USING(reversal_id)
      WHERE r.vendor=$1 AND r.environment=$2 AND r.application_id=$3 AND r.purchase_line_id=$4 AND a.reversal_id IS NULL ORDER BY r.created_at,r.reversal_id`,[p.vendor,p.environment,p.application_id,p.purchase_line_id])).rows
    const normalized=p.intake_key!=null
    const total=BigInt((await one(c,`SELECT COALESCE(sum(${normalized?'COALESCE(a.applied_credits,r.credits)':'r.credits'}),0) AS n
      FROM cloud_ai.purchase_reversals r JOIN cloud_ai.reversal_applications a USING(reversal_id) WHERE a.purchase_event_id=$1`,[p.purchase_event_id])).n)
    const restored=normalized ? BigInt((await one(c,`SELECT COALESCE(sum(l.credits),0) AS n
      FROM cloud_ai.purchase_events w JOIN cloud_ai.ledger_entries l USING(purchase_event_id)
      WHERE w.reinstates_line=$1 AND l.kind='purchase'`,[p.intake_key])).n) : 0n
    let remaining=BigInt(p.credits)-total+restored
    for(const r of reversals){
      const requested=BigInt(r.credits)
      if(r.account_id!==p.account_id || remaining<0n ||
        (r.intake_reason ? !normalized || requested!==BigInt(p.credits) : requested>remaining))
        fail('reversal_conflict',409)
      const applied=number(requested>remaining ? remaining : requested)
      remaining-=BigInt(applied)
      const a=await one(c,'SELECT balance,held FROM cloud_ai.accounts WHERE account_id=$1',[p.account_id])
      const claw=Math.min(number(a.balance)-number(a.held),applied)
      const debt=r.intake_reason&&reversalPolicy==='clamp' ? 0 : applied-claw
      await c.query('UPDATE cloud_ai.accounts SET balance=balance-$2,debt=debt+$3,spending_frozen=spending_frozen OR $3>0 WHERE account_id=$1',[p.account_id,claw,debt])
      const application=[r.reversal_id,p.purchase_event_id,claw,debt,date(at)]
      if(r.intake_reason)await c.query('INSERT INTO cloud_ai.reversal_applications VALUES($1,$2,$3,$4,$5,$6)',[...application,applied])
      else await c.query('INSERT INTO cloud_ai.reversal_applications VALUES($1,$2,$3,$4,$5)',application)
      if(emitEvent)await emitEvent(c,'credits.reversed',p.account_id,r.reversal_id,at,applied)
      for(const [kind,credits] of [['reversal',claw],['debt_recognized',debt]])if(credits)await c.query(`INSERT INTO cloud_ai.ledger_entries(entry_id,account_id,purchase_event_id,reversal_id,kind,credits,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)`,[`${kind}:${r.reversal_id}`,p.account_id,p.purchase_event_id,r.reversal_id,kind,credits,date(at)])
    }
  }
  async function recordGrant(c,p,credits,at){
    if(emitEvent)await emitEvent(c,'credits.granted',p.account_id,p.purchase_event_id,at,credits)
    await c.query(`INSERT INTO cloud_ai.ledger_entries(entry_id,account_id,purchase_event_id,kind,credits,created_at)
      VALUES($1,$2,$3,'purchase',$4,$5)`,[`purchase:${p.purchase_event_id}`,p.account_id,p.purchase_event_id,credits,date(at)])
  }
  async function grant(c,r,at,store=false,intake){
    validate(r,intake?.additionalVendor);if(r.vendor==='microsoft-store'&&!store)fail('fulfillment_required',409)
    await lock(c,r)
    let p=await one(c,`SELECT * FROM cloud_ai.purchase_events WHERE vendor=$1 AND environment=$2 AND application_id=$3 AND purchase_line_id=$4`,line(r)),applied=false
    if(p){if((intake&&p.intake_key!==r.purchaseLineId)||p.account_id!==r.owner||p.vendor_product_id!==r.productId||p.quantity!==r.quantity||
      (r.credits!==undefined&&number(p.credits)!==r.credits)||p.currency!==r.currency||number(p.amount_minor)!==r.amountMinor)fail('purchase_conflict',409)}
    else{
      const sku=await one(c,`SELECT * FROM cloud_ai.catalog_skus WHERE vendor=$1 AND environment=$2 AND application_id=$3 AND vendor_product_id=$4`,[r.vendor,r.environment,r.applicationId,r.productId])
      if(!sku||!sku.active||sku.currency!==r.currency||number(number(sku.amount_minor)*r.quantity)!==r.amountMinor)fail('invalid_purchase')
      const credits=number(number(sku.credits)*r.quantity)
      if(r.credits!==undefined&&r.credits!==credits)fail('invalid_purchase')
      const values=[randomUUID(),...line(r),r.owner,r.productId,r.quantity,r.currency,r.amountMinor,credits,date(at)]
      p=intake
        ? await one(c,`INSERT INTO cloud_ai.purchase_events VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
          [...values,r.purchaseLineId,intake.original ?? null])
        : await one(c,`INSERT INTO cloud_ai.purchase_events VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,values)
      if(!intake?.original){
        await c.query('UPDATE cloud_ai.accounts SET balance=balance+$2 WHERE account_id=$1',[r.owner,credits])
        await recordGrant(c,p,credits,at)
        await applyReversals(c,p,at)
      }
      applied=true
    }
    await c.query(`INSERT INTO cloud_ai.purchase_deliveries VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[r.vendor,r.environment,r.applicationId,r.eventId,p.purchase_event_id])
    const delivery=await one(c,`SELECT purchase_event_id FROM cloud_ai.purchase_deliveries WHERE vendor=$1 AND environment=$2 AND application_id=$3 AND vendor_event_id=$4`,[r.vendor,r.environment,r.applicationId,r.eventId])
    if(delivery.purchase_event_id!==p.purchase_event_id)fail('purchase_conflict',409)
    return {applied,purchaseEventId:p.purchase_event_id}
  }
  async function reverse(c,r,at,reason){
      if(!r||!['stripe','microsoft-store'].includes(r.vendor)||!['test','sandbox','live'].includes(r.environment)||
        ['applicationId','purchaseLineId','reversalId'].some(k=>typeof r[k]!=='string'||!r[k]||r[k].length>200)||!Number.isSafeInteger(r.credits)||r.credits<1)fail('invalid_purchase')
      identifier(r.owner);await lock(c,r)
      const values=[randomUUID(),r.vendor,r.environment,r.applicationId,r.reversalId,r.purchaseLineId,r.owner,r.credits,date(at)]
      const inserted=await one(c,`INSERT INTO cloud_ai.purchase_reversals VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9${reason?',$10':''})
        ON CONFLICT(vendor,environment,application_id,vendor_reversal_id) DO NOTHING RETURNING reversal_id`,reason?[...values,reason]:values)
      if(!inserted){
        const prior=await one(c,`SELECT * FROM cloud_ai.purchase_reversals WHERE vendor=$1 AND environment=$2 AND application_id=$3 AND vendor_reversal_id=$4`,[r.vendor,r.environment,r.applicationId,r.reversalId])
        if(prior.account_id!==r.owner||prior.purchase_line_id!==r.purchaseLineId||number(prior.credits)!==r.credits)fail('reversal_conflict',409)
        return {applied:false,reversalId:prior.reversal_id}
      }
      const p=await one(c,`SELECT * FROM cloud_ai.purchase_events WHERE vendor=$1 AND environment=$2 AND application_id=$3 AND purchase_line_id=$4`,line(r))
      if(p)await applyReversals(c,p,at)
      return {applied:true,pending:!p,reversalId:inserted.reversal_id}
  }
  const operations = {
    grantPurchase:({receipt,at,signal})=>tx(c=>{if(signal?.aborted)fail('generation_stopped');return grant(c,receipt,at)}),
    reversePurchase:({receipt,at})=>tx(async c=>{
      const {reversalId,...result}=await reverse(c,receipt,at)
      return result
    }),
    fulfillmentIntent:({receipt:r,at})=>tx(async c=>{
      validate(r);if(r.vendor!=='microsoft-store')fail('invalid_purchase');await lock(c,r)
      const prior=await one(c,`SELECT * FROM cloud_ai.store_fulfillments WHERE environment=$1 AND application_id=$2 AND store_item_id=$3 AND quantity_ordinal=1`,[r.environment,r.applicationId,r.purchaseLineId])
      if(prior){if(prior.account_id!==r.owner||prior.store_product_id!==r.productId||prior.quantity!==r.quantity||prior.verified_receipt.currency!==r.currency||prior.verified_receipt.amountMinor!==r.amountMinor)fail('purchase_conflict',409);return {id:prior.fulfillment_id,trackingId:prior.tracking_id}}
      const sku=await one(c,`SELECT * FROM cloud_ai.catalog_skus WHERE vendor=$1 AND environment=$2 AND application_id=$3 AND vendor_product_id=$4`,[r.vendor,r.environment,r.applicationId,r.productId])
      if(!sku||!sku.active||sku.currency!==r.currency||number(sku.amount_minor)*r.quantity!==r.amountMinor||
        (r.credits!==undefined&&r.credits!==number(number(sku.credits)*r.quantity)))fail('invalid_purchase')
      const id=randomUUID(),trackingId=randomUUID()
      // Persist normalized, verified fields only; never an access token/proof blob.
      const receipt=Object.fromEntries([...fields,'owner','quantity','amountMinor','status'].map(k=>[k,r[k]]))
      await c.query(`INSERT INTO cloud_ai.store_fulfillments(fulfillment_id,tracking_id,account_id,environment,application_id,store_product_id,store_item_id,quantity,status,verified_receipt)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'intent',$9)`,[id,trackingId,r.owner,r.environment,r.applicationId,r.productId,r.purchaseLineId,r.quantity,receipt])
      return {id,trackingId}
    }),
    acknowledgeFulfillment:({id,trackingId})=>tx(async c=>{
      const row=await one(c,`UPDATE cloud_ai.store_fulfillments SET status='acknowledged' WHERE fulfillment_id=$1 AND tracking_id=$2 AND status='intent' RETURNING fulfillment_id`,[id,trackingId])
      if(row)return true
      return !!await one(c,`SELECT fulfillment_id FROM cloud_ai.store_fulfillments WHERE fulfillment_id=$1 AND tracking_id=$2 AND status IN ('acknowledged','granted')`,[id,trackingId])
    }),
    grantFulfillment:({id,at})=>tx(async c=>{
      const initial=await one(c,'SELECT verified_receipt FROM cloud_ai.store_fulfillments WHERE fulfillment_id=$1',[id]);if(!initial)fail('invalid_purchase')
      await lock(c,initial.verified_receipt)
      const f=await one(c,'SELECT * FROM cloud_ai.store_fulfillments WHERE fulfillment_id=$1 FOR UPDATE',[id])
      if(f.status==='granted')return {applied:false}
      if(f.status!=='acknowledged')fail('fulfillment_unverified',409)
      const result=await grant(c,f.verified_receipt,at,true)
      await c.query("UPDATE cloud_ai.store_fulfillments SET status='granted',purchase_event_id=$2 WHERE fulfillment_id=$1",[id,result.purchaseEventId]);return result
    }),
  }
  if (creditIntake === undefined) return operations
  const { resolveSku, resolveReversal } = creditIntake ?? {}
  if (typeof resolveSku !== 'function' || typeof resolveReversal !== 'function') throw new Error('invalid_credit_intake_configuration')
  const intakeLock=(c,id)=>c.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cloud-ai-intake:' || $1,0))",[id])
  const findGrant=(c,id)=>one(c,'SELECT * FROM cloud_ai.purchase_events WHERE intake_key=$1',[id])
  const findReversal=(c,id,reason)=>one(c,`SELECT reversal_id FROM cloud_ai.purchase_reversals
    WHERE purchase_line_id=$1 AND intake_reason=$2`,[id,reason])
  function assertSamePurchase(p,r){
    if(p.account_id!==r.owner||number(p.credits)!==r.credits||p.vendor!==r.vendor||
      p.environment!==r.environment||p.application_id!==r.applicationId)fail('purchase_conflict',409)
  }
  async function reinstate(c,root,at){
    const purchase=await findGrant(c,root)
    if(!purchase)return
    const candidate=await one(c,`SELECT w.*, a.clawed_back, a.debt_recorded
      FROM cloud_ai.purchase_events w
      JOIN cloud_ai.reversal_applications a ON a.purchase_event_id=$2
      JOIN cloud_ai.purchase_reversals r USING(reversal_id)
      WHERE w.reinstates_line=$1 AND r.intake_reason='chargeback' AND NOT EXISTS(
        SELECT 1 FROM cloud_ai.purchase_reversals x WHERE x.purchase_line_id=$1 AND x.intake_reason IN ('refund','store_revoked')
      ) AND NOT EXISTS(
        SELECT 1 FROM cloud_ai.purchase_events paid JOIN cloud_ai.ledger_entries l USING(purchase_event_id)
        WHERE paid.reinstates_line=$1 AND l.kind='purchase'
      ) ORDER BY w.created_at,w.purchase_event_id LIMIT 1`,[root,purchase.purchase_event_id])
    if(!candidate)return
    assertSamePurchase(purchase,{owner:candidate.account_id,credits:number(candidate.credits),vendor:candidate.vendor,
      environment:candidate.environment,applicationId:candidate.application_id})
    const recognized=number(candidate.debt_recorded), restored=number(candidate.clawed_back)+recognized
    if(!restored)return
    const wallet=await account(c,purchase.account_id), repaid=Math.min(number(wallet.debt),recognized)
    await c.query(`UPDATE cloud_ai.accounts SET balance=balance+$2,debt=debt-$3,
      spending_frozen=spending_frozen AND NOT ($3>0 AND debt=$3) WHERE account_id=$1`,[purchase.account_id,restored-repaid,repaid])
    await recordGrant(c,candidate,restored,at)
  }
  // The contract IDs are locked as a family. A won dispute stays pending until
  // the chargeback actually removes credits from the original purchase.
  return {
    ...operations,
    async grantCredits({ purchaseEventId, source, accountId:owner, sku, credits, occurredAt } = {}) {
      const standard = source==='stripe'||source==='msstore'
      const extra = !standard&&additionalGrantSource?.source===source ? additionalGrantSource : undefined
      const validId = extra ? validExternalId(purchaseEventId)&&extra.acceptsId(purchaseEventId) : validPurchaseId(purchaseEventId,source)
      if (!validId || !validExternalId(sku) ||
          !Number.isSafeInteger(credits) || credits<1 || !Number.isSafeInteger(occurredAt))fail('invalid_purchase')
      identifier(owner)
      const won=source==='stripe'&&purchaseEventId.endsWith(':won')
      const existing=await tx(c=>findGrant(c,purchaseEventId))
      if(existing){
        if(existing.account_id!==owner||number(existing.credits)!==credits)fail('purchase_conflict',409)
        return {grantId:existing.purchase_event_id,duplicate:true}
      }
      const mapping=await resolveSku({source,sku,purchaseEventId,accountId:owner})
      const original=mapping?.originalPurchaseEventId
      const vendor=extra?.vendor??(source==='stripe'?'stripe':'microsoft-store')
      if(!mapping || mapping.vendor!==vendor || (extra&&mapping.environment!=='test') ||
        (won ? !validPurchaseId(original,'stripe')||original.endsWith(':won') : original!==undefined) ||
        (source==='msstore'&&mapping.fulfilled!==true))fail('invalid_purchase')
      const receipt={...mapping,owner,credits,purchaseLineId:purchaseEventId,eventId:purchaseEventId,status:'paid'}
      return tx(async c=>{
        await intakeLock(c,original??purchaseEventId)
        const prior=await findGrant(c,purchaseEventId)
        if(prior){
          if(prior.reinstates_line!==(original??null))fail('purchase_conflict',409)
          assertSamePurchase(prior,receipt)
          return {grantId:prior.purchase_event_id,duplicate:true}
        }
        if(original){
          // The event ID itself is global even if two requests supply different original IDs.
          await intakeLock(c,purchaseEventId)
          const raced=await findGrant(c,purchaseEventId)
          if(raced){
            if(raced.reinstates_line!==original)fail('purchase_conflict',409)
            assertSamePurchase(raced,receipt)
            return {grantId:raced.purchase_event_id,duplicate:true}
          }
          const p=await findGrant(c,original)
          if(p)assertSamePurchase(p,receipt)
        }
        const pending=(await c.query(`SELECT * FROM cloud_ai.purchase_reversals WHERE purchase_line_id=$1 AND intake_reason IS NOT NULL`,
          [original??purchaseEventId])).rows
        for(const reversal of pending)assertSamePurchase(reversal,receipt)
        const result=await grant(c,receipt,occurredAt,source==='msstore',{original,additionalVendor:extra?.vendor})
        await reinstate(c,original??purchaseEventId,occurredAt)
        return {grantId:result.purchaseEventId,duplicate:!result.applied}
      })
    },
    async reverseGrant({ purchaseEventId, reason } = {}) {
      const source=typeof purchaseEventId==='string' ? purchaseEventId.split(':')[0] : undefined
      if(!validPurchaseId(purchaseEventId,source)||purchaseEventId.endsWith(':won')||
        !(source==='stripe'?['refund','chargeback']:['store_revoked']).includes(reason))fail('invalid_purchase')
      const existing=await tx(c=>findReversal(c,purchaseEventId,reason))
      if(existing)return {reversalId:existing.reversal_id,duplicate:true}
      const resolved=await resolveReversal({purchaseEventId,reason})
      if(!resolved)fail('reversal_unresolved',409)
      const {occurredAt,...receipt}=resolved
      if(receipt.vendor!==(source==='stripe'?'stripe':'microsoft-store'))fail('invalid_purchase')
      const reversalId='intake:'+createHash('sha256').update(JSON.stringify([purchaseEventId,reason])).digest('hex')
      return tx(async c=>{
        await intakeLock(c,purchaseEventId)
        const prior=await findReversal(c,purchaseEventId,reason)
        if(prior)return {reversalId:prior.reversal_id,duplicate:true}
        const p=await findGrant(c,purchaseEventId)
        if(p)assertSamePurchase(p,receipt)
        const result=await reverse(c,{...receipt,purchaseLineId:purchaseEventId,reversalId},occurredAt,reason)
        await reinstate(c,purchaseEventId,occurredAt)
        return {reversalId:result.reversalId,duplicate:!result.applied}
      })
    },
  }
}
function validExternalId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value)
}
function validPurchaseId(id,source){
  return validExternalId(id) && (source==='stripe' ? /^stripe:[A-Za-z0-9_-]+(?::won)?$/.test(id)
    : source==='msstore' && /^msstore:[A-Za-z0-9_.-]+$/.test(id))
}
module.exports={purchaseOperations}
