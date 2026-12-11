import { Link } from 'react-router-dom'
import { SITE } from '../config/site'
import { ToolLayout } from './ToolLayout'

const tools = [
  { to: SITE.paths.audioTrimmer, title: 'Audio trimmer', action: 'Trim audio', description: 'Find the part you want on a waveform, soften the edges with fades, and save it as a WAV.' },
  { to: SITE.paths.microphoneTest, title: 'Microphone and level test', action: 'Test microphone', description: 'Check whether your browser hears your microphone, see its peak and average levels, and play back a short sample.' },
  { to: SITE.paths.discordSetup, title: 'Discord audio setup', action: 'Find setup steps', description: 'Get the steps for voice only, SlipUpClipz soundboard routing, or fixing echo on Windows.' },
]

export function ToolsPage() {
  return (
    <ToolLayout title="Free browser audio tools" path={SITE.paths.tools}
      description="Prepare a soundboard clip, check your microphone, or find the right audio routing before opening a call.">
      <ul className="tool-grid">
        {tools.map(({ to, title, action, description }) => (
          <li key={to}>
            <Link className="tool-card panel" to={to}>
              <h2>{title}</h2>
              <p className="tool-copy">{description}</p>
              <span className="tool-link">{action} →</span>
            </Link>
          </li>
        ))}
      </ul>
      <section className="tool-stack" style={{ marginTop: '2rem' }}>
        <h2>Prepare your audio before a call</h2>
        <p className="tool-copy">If you want to keep a moment from a longer file, start with the trimmer. If people can hear your clips but your voice is missing, test your physical microphone first, then use the setup helper to check where the signal goes.</p>
        <p className="tool-note">The audio tools process files and microphone samples in this tab without uploading them. The setup helper uses your answers to display instructions on this page.</p>
      </section>
    </ToolLayout>
  )
}
