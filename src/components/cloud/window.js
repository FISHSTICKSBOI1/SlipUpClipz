const cloud = window.cloudAI
const element = id => document.getElementById(id)
const show = (id, visible) => { element(id).hidden = !visible }
const setText = (id, text) => {
  const node = element(id)
  if (node.textContent !== text) node.textContent = text
}

const messages = {
  unauthenticated: 'Your session ended. Sign in again.',
  token_expired: 'Your session expired. Refresh your account or sign in again.',
  auth_unavailable: 'The sign-in service is unavailable.',
  invalid_grant: 'The sign-in request expired. Try again.',
  sign_in_denied: 'Sign-in was declined.',
  sign_in_timeout: 'Sign-in timed out. Try again.',
  sign_in_cancelled: 'Sign-in was cancelled.',
  invalid_auth_token: 'The sign-in service returned an invalid session.',
  secure_storage_unavailable: 'Secure storage is temporarily unavailable. Try signing in again later.',
  saved_sign_in_unreadable: 'Your saved sign-in could not be read. Reset it to sign in again.',
  sign_out_revoke_failed: 'You signed out on this device. The server could not confirm revocation.',
  invalid_request: 'Check your inputs and try again.',
  invalid_body: 'Check your inputs and try again.',
  invalid_json: 'The server could not read this request.',
  invalid_audio: 'Choose a WAV that matches the reference format shown below.',
  reference_unreadable: 'The reference file could not be read.',
  reference_required: 'Choose a reference WAV first.',
  reference_expired: 'The reference upload expired. Choose the file again.',
  body_too_large: 'The reference or text exceeds the upload limit.',
  insufficient_credits: 'You need a prepaid credit to generate audio.',
  cloud_access_denied: 'This account cannot access Cloud AI.',
  consent_required: 'Confirm consent and speaker permission before trying again.',
  consent_revoked: 'Consent was revoked. Confirm speaker permission again.',
  not_found: 'The requested item is no longer available.',
  job_not_found: 'This generation is no longer available.',
  idempotency_conflict: 'The server rejected the repeated request.',
  output_unavailable: 'The audio is no longer available.',
  rate_limited: 'Cloud AI is rate limited. Wait before trying again.',
  cloud_timeout: 'The Cloud AI request timed out.',
  invalid_response: 'Cloud AI returned an unreadable response.',
  cloud_job_active: 'This generation is still active.',
  selection_in_progress: 'A reference file picker is already open.',
  cloud_unavailable: 'Cloud AI is temporarily unavailable.',
  capacity_unavailable: 'Cloud AI generation capacity is temporarily unavailable.',
  storage_unavailable: 'Cloud AI storage is temporarily unavailable.',
  recovery_unavailable: 'The local recovery record could not be accessed.',
  cloud_recovery_required: 'Refresh to recover your previous generation.',
  submission_unconfirmed: 'Cloud AI could not confirm the submission.',
}

const progress = {
  queued: 'Queued',
  starting: 'Starting generation',
  running: 'Generating audio',
  succeeded: 'Audio ready',
  failed: 'Generation failed',
  cancelled: 'Generation cancelled',
  expired: 'Generation expired',
}

let checkingSession = !!cloud
let activity = ''
let recoveryChecked = false
let loadingBalance = false
let signedIn = false
let signInPending = false
let savedSignInUnreadable = false
let busy = false
let balance = null
let needsCredits = false
let consent = null
let reference = null
let recovering = false
let job = null
let audioUrl = null
let pollAt = 0
let limitedUntil = 0
let timer

const active = () => job && ['queued', 'starting', 'running'].includes(job.status)
const rateLimited = () => Date.now() < limitedUntil

function render() {
  const locked = busy || rateLimited()
  show('signed-out', !signedIn && !checkingSession)
  setText('activity', signInPending ? 'Complete sign-in in your browser.' : activity || (rateLimited() ? 'Please wait before trying again.' : ''))
  show('cancel-sign-in', signInPending)
  show('reset-saved-sign-in', !signedIn && savedSignInUnreadable)
  element('sign-in').disabled = !cloud || locked
  element('reset-saved-sign-in').disabled = !cloud || locked
  show('account', signedIn)
  show('generate', signedIn && !job && !recovering)
  show('recovery', recovering)
  show('job', !!job)
  show('cancel', active())
  show('load-audio', job?.status === 'succeeded' && !audioUrl)
  show('new-job', !!job && !active())
  show('player', !!audioUrl)
  show('save', !!audioUrl)
  show('buy', needsCredits || (balance && balance.available <= 0))
  setText('balance', balance
    ? `${balance.available} available · ${balance.reserved} reserved`
    : loadingBalance ? 'Loading credits…' : 'Credits unavailable. Refresh account to try again.')
  setText('submit-hint', !recoveryChecked ? 'Refresh account to check for previous generations.'
    : needsCredits ? 'You need 1 available credit.'
      : !reference || !element('attestation').checked ? 'Choose a WAV and confirm speaker permission to continue.' : '')
  setText('reference-name', reference ?? 'No file selected')
  const status = job ? progress[job.status] : ''
  setText('progress', job?.status === 'failed' && messages[job.error] ? status + '. ' + messages[job.error] : status)
  for (const id of ['refresh', 'pick', 'lookup', 'retry', 'cancel', 'load-audio', 'new-job', 'delete-data']) {
    element(id).disabled = locked
  }
  element('revoke').disabled = locked || !consent
  element('submit').disabled = locked || !recoveryChecked || !reference || !element('attestation').checked
    || !balance || balance.available < 1 || needsCredits
  element('sign-out').disabled = busy
  schedule()
}

function clearAudio() {
  if (!audioUrl) return
  const player = element('player')
  player.pause()
  player.removeAttribute('src')
  player.load()
  element('save').removeAttribute('href')
  URL.revokeObjectURL(audioUrl)
  audioUrl = null
}

function clearAccount() {
  signedIn = false
  recoveryChecked = false
  balance = null
  needsCredits = false
  consent = null
  reference = null
  recovering = false
  job = null
  pollAt = 0
  limitedUntil = 0
  element('generate').reset()
  setText('deletion', '')
  clearAudio()
}

function showError(error) {
  const code = error?.code ?? 'cloud_unavailable'
  if (code === 'unauthenticated') clearAccount()
  if (code === 'saved_sign_in_unreadable') {
    clearAccount()
    savedSignInUnreadable = true
  }
  if (code === 'job_not_found' && job) updateJob(null)
  if (code === 'invalid_grant') clearAccount()
  if (code === 'insufficient_credits') needsCredits = true
  if (code === 'consent_required' || code === 'consent_revoked') {
    consent = null
    element('attestation').checked = false
  }
  if (code === 'submission_unconfirmed' || code === 'cloud_recovery_required') recovering = true
  if (code === 'rate_limited' || (code === 'submission_unconfirmed' && error.retryAfterMs != null)) {
    limitedUntil = Date.now() + Math.max(250, error.retryAfterMs ?? 1000)
  }
  setText('error', messages[code] ?? 'The Cloud AI request could not be completed.')
}

async function call(method, ...args) {
  const result = await cloud[method](...args)
  if (result.ok) return result.value
  throw Object.assign(new Error(result.error), { code: result.error, retryAfterMs: result.retryAfterMs })
}

async function run(operation, pendingText = '', allowWhileLimited = false) {
  if (!cloud || busy || (!allowWhileLimited && rateLimited())) return
  const focused = document.activeElement
  busy = true
  activity = pendingText
  if (pendingText) setText('error', '')
  render()
  try { await operation() } catch (error) { showError(error) } finally {
    busy = false
    activity = ''
    checkingSession = false
    render()
    // A completed action can hide its own button or the entire section.
    if (focused && focused !== document.body && document.activeElement === document.body) {
      const target = !focused.disabled && !focused.closest('[hidden]') ? focused
        : !signedIn ? element('sign-in-title')
          : recovering ? element('recovery-title')
            : job ? element(audioUrl ? 'player' : 'job-title') : element('generate-title')
      target.focus()
    }
  }
}
function updateJob(next) {
  if (next?.id !== job?.id) clearAudio()
  job = next
  pollAt = active() ? Date.now() + (job.retryAfterMs ?? 1000) : 0
}

async function refreshBalance() {
  loadingBalance = true
  balance = null
  render()
  try {
    balance = await call('balance')
    needsCredits = balance.available < 1
  } finally {
    loadingBalance = false
  }
}

async function recover(retry) {
  const result = await call('recover', retry)
  recoveryChecked = true
  recovering = result.state === 'submission_unconfirmed'
  updateJob(result.state === 'job' ? result.job : null)
}

async function refresh() {
  const session = await call('status', { action: 'session' })
  if (!session.signedIn) return clearAccount()
  signedIn = true
  savedSignInUnreadable = false
  setText('consent-text', session.consentText)
  if (!active() || Date.now() >= pollAt) {
    recoveryChecked = false
    try {
      await recover(false)
    } catch (error) {
      if (error.code !== 'submission_unconfirmed') throw error
      showError(error)
    }
  }
  await refreshBalance()
}

function schedule() {
  clearTimeout(timer)
  if (busy) return
  const next = Math.max(pollAt, limitedUntil)
  if (next > Date.now() || pollAt) {
    timer = setTimeout(() => {
      if (active()) {
        void run(async () => {
          pollAt = Date.now() + 3000
          const result = await call('job', job.id)
          updateJob(result)
          if (!active()) await refreshBalance()
        })
      } else render()
    }, Math.max(0, next - Date.now()))
  }
}

function onClick(id, pendingText, handler, allowWhileLimited = false) {
  element(id).addEventListener('click', () => { void run(handler, pendingText, allowWhileLimited) })
}

element('local').addEventListener('click', () => window.close())
element('attestation').addEventListener('change', render)
onClick('refresh', 'Refreshing account…', refresh)
onClick('sign-in', 'Opening sign-in…', async () => {
  signInPending = true
  render()
  try {
    await call('signIn')
    await refresh()
  } finally {
    signInPending = false
  }
})
element('cancel-sign-in').addEventListener('click', async () => {
  if (!signInPending) return
  element('cancel-sign-in').disabled = true
  try { await call('cancelSignIn') } catch (error) { showError(error) } finally {
    element('cancel-sign-in').disabled = false
  }
})
onClick('reset-saved-sign-in', 'Resetting saved sign-in…', async () => {
  await call('resetSavedSignIn')
  savedSignInUnreadable = false
})
onClick('sign-out', 'Signing out…', async () => {
  try { await call('signOut') } finally { clearAccount() }
}, true)
onClick('pick', 'Choose a WAV in the file picker.', async () => {
  const selected = await call('pickReference')
  if (selected) reference = selected.name
})
element('generate').addEventListener('submit', event => {
  event.preventDefault()
  if (element('submit').disabled) return
  void run(async () => {
    consent = await call('consent', { action: 'record', speakerAttestation: true })
    reference = null
    updateJob(await call('submit', {
      consentId: consent.consentId,
      text: element('prompt').value,
      refText: element('transcript').value,
    }))
    element('generate').reset()
    await refreshBalance()
  }, 'Submitting generation…')
})
for (const [id, retry] of [['lookup', false], ['retry', true]]) {
  onClick(id, retry ? 'Retrying the same request…' : 'Checking the original submission…', async () => {
    await recover(retry)
    await refreshBalance()
  })
}
onClick('cancel', 'Cancelling generation…', async () => {
  updateJob(await call('cancel', job.id))
  await refreshBalance()
})
onClick('load-audio', 'Loading audio…', async () => {
  const bytes = await call('audio', job.id)
  audioUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
  element('player').src = audioUrl
  element('save').href = audioUrl
})
onClick('new-job', 'Preparing a new generation…', async () => {
  if (job.status === 'succeeded') await call('forget', job.id)
  updateJob(null)
  await refreshBalance()
})
onClick('revoke', 'Revoking consent…', async () => {
  await call('revokeConsent', consent.consentId)
  consent = null
  element('attestation').checked = false
})
onClick('delete-data', 'Requesting data deletion…', async () => {
  if (!window.confirm('Request deletion of Cloud AI recordings, generated audio and text? Credit, purchase and consent records may be retained.')) return
  const result = await call('deleteAccountData', { action: 'deleteData', confirmed: true })
  consent = null
  reference = null
  recovering = false
  element('generate').reset()
  updateJob(null)
  setText('deletion', result.state === 'completed' ? 'Data deletion completed.' : 'Data deletion requested.')
  await refreshBalance()
})
window.addEventListener('pagehide', clearAudio)
if (cloud) void run(refresh, 'Checking your Cloud AI session…')
else { showError({ code: 'cloud_unavailable' }); render() }
