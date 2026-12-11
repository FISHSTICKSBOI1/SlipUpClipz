import { Link } from 'react-router-dom'
import { BottomCta } from '../components/BottomCta'
import { Button } from '../components/Button'
import { SectionHeading } from '../components/SectionHeading'
import { Seo } from '../components/Seo'
import { WorkflowDemo } from '../components/WorkflowDemo'
import { SITE } from '../config/site'

export function HowItWorksPage() {
  return (
    <>
      <Seo
        title="How It Works — SlipUpClipz"
        description="Capture recent audio, trim the best part, add it to a soundboard pad, and replay it instantly."
        path={SITE.paths.howItWorks}
      />

      <section className="section-space">
        <div className="site-container">
          <SectionHeading as="h1"
            eyebrow="How it works"
            title="Capture → Trim → Add → Replay"
            description="Four beats for the soundboard. Pro can also create new speech from a short reference with AI Voice Clip Cloning, with the speaker’s permission."
          />

          <div className="mt-10">
            <WorkflowDemo />
          </div>

          <div className="mt-12 flex flex-wrap justify-center gap-3">
            <Button href={SITE.downloadUrl} className="btn-lift">
              Download for Windows
            </Button>
            <Button to={SITE.paths.features} variant="secondary" className="btn-lift">
              Explore features
            </Button>
            <Link
              to={SITE.paths.help}
              className="inline-flex items-center text-sm font-semibold text-slate-400 hover:text-white"
            >
              Need setup help?
            </Link>
          </div>
        </div>
      </section>

      <BottomCta />
    </>
  )
}
