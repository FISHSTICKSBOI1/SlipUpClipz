import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { SITE } from '../config/site'
import { useHydrated } from '../lib/useHydrated'
import { ToolLayout } from './ToolLayout'

type Goal = 'voice' | 'pads' | 'echo'
const DISCORD_HELP = 'https://support.discord.com/hc/en-us/articles/360045138471-Discord-Voice-and-Video-Troubleshooting-Guide'
const DISCORD_MIC = 'https://support.discord.com/hc/en-us/articles/360020641332-Mic-Testing'
const ROUTING_GUIDE = SITE.paths.help + '/route-discord-audio-and-fix-echo'

const goals = {
  voice: 'Use my microphone in Discord',
  pads: 'Send my microphone and soundboard pads to Discord',
  echo: 'Fix echo or doubled audio',
}

const troubleshooting = [
  {
    title: 'The cable is missing in SlipUpClipz or Discord',
    text: 'Reboot after installing VB-CABLE. Check Windows for both endpoints, then reopen SlipUpClipz and Discord. CABLE Input is a playback device. CABLE Output is a recording device.',
  },
  {
    title: 'Pads come through, but my voice is missing',
    text: 'Check that the mic you speak into is selected on Clips and that Microphone is on in the Live audio mixer. Check Mic volume. To separate a hardware issue from routing, use the browser microphone test with your physical mic as the default input.',
  },
  {
    title: 'My voice comes through, but pads go quiet',
    text: 'Check that Discord still uses CABLE Output and SlipUpClipz Output is CABLE Input, then test a pad again. Check its volume and the mixer’s Soundboard volume. If Discord makes a clip cut out, temporarily compare with Noise Suppression disabled under Voice & Video → Voice, then restore your preference.',
  },
  {
    title: 'Neither my voice nor the pads come through',
    text: 'Check the two cable endpoints, make sure you are unmuted, and verify Input Mode in Discord’s Voice settings. If using Push to Talk, hold the assigned key while testing in a call.',
  },
]

export function DiscordSetupPage() {
  const ready = useHydrated()
  const [goal, setGoal] = useState<Goal>('voice')
  const [cableReady, setCableReady] = useState(false)
  const [result, setResult] = useState({ goal, cableReady, submitted: false })
  const heading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    if (result.submitted) heading.current?.focus()
  }, [result])

  function showSteps(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setResult({ goal, cableReady, submitted: true })
  }

  return (
    <ToolLayout title="Discord and virtual cable setup" path={SITE.paths.discordSetup}
      description="Choose what you want friends to hear and get the steps for Discord on Windows and the SlipUpClipz soundboard.">
      <section className="tool-panel panel tool-stack" aria-labelledby="routing-heading">
        <h2 id="routing-heading">Find your setup steps</h2>
        <form className="tool-stack" onSubmit={showSteps}>
          <label className="tool-field">
            What do you want to do?
            <select disabled={!ready} value={goal} onChange={(event) => setGoal(event.currentTarget.value as Goal)}>
              {Object.entries(goals).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {goal === 'pads' && (
            <label className="tool-check">
              <input type="checkbox" checked={cableReady} onChange={(event) => setCableReady(event.currentTarget.checked)} />
              VB-CABLE is installed and Windows has restarted
            </label>
          )}
          <button type="submit" disabled={!ready} className="tool-button tool-button-primary">Show steps</button>
          <noscript><p className="tool-note">Enable JavaScript to choose a setup, or read the <a href={ROUTING_GUIDE} className="tool-link">full routing guide</a>.</p></noscript>
        </form>
        <div className="tool-stack" aria-labelledby="routing-result">
          <h3 id="routing-result" tabIndex={-1} ref={heading}>{goals[result.goal]}</h3>
          {result.goal === 'voice' && (
            <ol className="tool-list tool-copy">
              <li>In Discord, open <strong>User Settings → Voice &amp; Video → Voice</strong>. Set <strong>Input Device</strong> to your physical microphone and <strong>Output Device</strong> to your headphones.</li>
              <li>Under <strong>Mic Test</strong>, select <strong>Let’s Check</strong>, talk, and listen for playback. Select <strong>Stop Testing</strong> before returning to your call.</li>
            </ol>
          )}
          {result.goal === 'pads' && (
            <ol className="tool-list tool-copy">
              {!result.cableReady && <li>Get VB-CABLE for Windows from <a className="tool-link" href={SITE.vbAudioUrl}>VB-Audio</a>. Extract all files, run the setup program as administrator, then reboot. In Windows, check that both cable endpoints are present and keep your normal playback on your headphones.</li>}
              <li>In SlipUpClipz, open <strong>Clips</strong> and choose your physical device in the <strong>Microphone</strong> selector.</li>
              <li>Open <strong>Soundboard</strong>. If the <strong>Microphone</strong> switch in <strong>Live audio mixer</strong> is already on, turn it off. In <strong>Output</strong>, choose your headphones by name so SlipUpClipz has a local playback device.</li>
              <li>Change <strong>Output</strong> to <strong>CABLE Input</strong>, then turn on <strong>Microphone</strong> in the mixer. Look for “Microphone is going to voice chat.” If SlipUpClipz asks for headphones, repeat the previous step with an explicit headphone device.</li>
              <li>In Discord, open <strong>User Settings → Voice &amp; Video → Voice</strong>. Set <strong>Input Device</strong> to <strong>CABLE Output</strong> and <strong>Output Device</strong> to your headphones.</li>
              <li>Use Discord’s <strong>Mic Test → Let’s Check</strong> to speak and play a pad, then choose <strong>Stop Testing</strong>. Confirm both sources in a private call. If a pad sounds too loud, lower its per-pad volume in SlipUpClipz.</li>
            </ol>
          )}
          {result.goal === 'echo' && (
            <ol className="tool-list tool-copy">
              <li>Use headphones and set Discord’s <strong>Output Device</strong> to them under <strong>User Settings → Voice &amp; Video → Voice</strong>. Sending call playback to the same cable used as your mic can feed friends’ voices back to them.</li>
              <li>In the SlipUpClipz <strong>Soundboard</strong>, switch off <strong>Hear myself</strong>. End any Discord <strong>Mic Test</strong> with <strong>Stop Testing</strong>. In Windows, check the mic’s monitoring setting and turn off <strong>Listen to this device</strong> if enabled.</li>
              <li>For the combined mix, select <strong>CABLE Output</strong> as the Discord <strong>Input Device</strong>. If a game or a second app in the same call also transmits your voice, mute the duplicate path. Test your voice, then play a pad.</li>
            </ol>
          )}
        </div>
      </section>
      <section className="tool-stack tool-copy">
        <h2>How the cable works</h2>
        <p>Think in terms of where the sound enters and exits the cable. SlipUpClipz sends mic and pads into <strong>CABLE Input</strong>. Discord receives the mix from <strong>CABLE Output</strong>. Your headphones carry the call you listen to. Keeping call playback on headphones helps prevent echo and still lets you choose what the Clip button records.</p>
      </section>
      <section className="tool-stack tool-steps tool-copy">
        <h2>Troubleshooting</h2>
        {troubleshooting.map(({ title, text }) => (
          <details key={title}>
            <summary>{title}</summary>
            <p>{text}</p>
          </details>
        ))}
        <p className="tool-actions">
          <Link className="tool-link" to={SITE.paths.microphoneTest}>Test your microphone</Link>
          <Link className="tool-link" to={ROUTING_GUIDE}>Read the full routing guide</Link>
        </p>
        <p className="tool-note">References checked December 11, 2026. <a className="tool-link" href={DISCORD_HELP}>Discord voice settings</a> · <a className="tool-link" href={DISCORD_MIC}>Discord Mic Test</a> · <a className="tool-link" href={SITE.vbAudioUrl}>VB-Audio VB-CABLE</a></p>
      </section>
      <section className="tool-stack">
        <h2>Setup helper privacy</h2>
        <p className="tool-copy">Your choices stay in this tab. This helper reads no microphone or audio and changes no settings. Reference links open the respective providers’ sites when selected.</p>
      </section>
    </ToolLayout>
  )
}
