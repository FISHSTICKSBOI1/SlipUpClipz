import { Link, Navigate, useParams } from 'react-router-dom'
import { ScreenshotFrame } from '../components/ScreenshotFrame'
import { Seo } from '../components/Seo'
import { StillNeedHelp } from '../components/StillNeedHelp'
import { SITE } from '../config/site'
import {
  getArticleBySlug,
  HELP_ARTICLES,
  HELP_CATEGORIES,
  type HelpCategoryId,
} from '../data/helpArticles'

type ShotKey = keyof typeof SITE.screenshots

const CATEGORY_SHOT: Record<HelpCategoryId, ShotKey> = {
  'getting-started': 'onboarding',
  clipping: 'clips',
  soundboard: 'soundboard',
  discord: 'settings',
  'voice-effects': 'voiceEffects',
  updates: 'settings',
  'ai-voice': 'settings',
}

const SLUG_SHOT: Record<string, ShotKey> = {
  'capture-trim-replay-first-clip': 'clips',
  'first-time-guided-tour': 'onboarding',
  'choosing-replay-audio-source': 'clips',
  'setting-the-clip-hotkey': 'clips',
  'clip-button-does-nothing': 'clips',
  'clip-has-no-audio': 'trim',
  'could-not-decode-clip': 'trim',
  'soundboard-cannot-be-heard': 'soundboard',
  'hotkey-does-not-work': 'soundboard',
  'imported-mp3-wav-will-not-play': 'soundboard',
  'stop-all-sounds': 'soundboard',
  'adjusting-pad-volume': 'soundboard',
  'enabling-voice-effects': 'voiceEffects',
  'adjusting-pitch-and-bass': 'voiceEffects',
  'using-voice-presets': 'voiceEffects',
  'reducing-delay-or-distortion': 'voiceEffects',
  'checking-for-updates': 'settings',
  'restarting-to-install': 'settings',
  'activating-pro': 'settings',
}

const RELATED_TOOLS: Record<string, { path: string; label: string }[]> = {
  'capture-trim-replay-first-clip': [{ path: SITE.paths.audioTrimmer, label: 'Trim an audio file in your browser' }],
  'route-discord-audio-and-fix-echo': [
    { path: SITE.paths.discordSetup, label: 'Find your Discord setup steps' },
    { path: SITE.paths.microphoneTest, label: 'Test your microphone in your browser' },
  ],
  'fix-silent-clips-system-audio-and-hotkeys': [{ path: SITE.paths.microphoneTest, label: 'Check your microphone signal' }],
}

export function HelpArticlePage() {
  const { slug = '' } = useParams()
  const article = getArticleBySlug(slug)

  if (!article) {
    return <Navigate to={SITE.paths.help} replace />
  }

  const category = HELP_CATEGORIES.find((c) => c.id === article.category)
  const shot = SLUG_SHOT[article.slug] ?? CATEGORY_SHOT[article.category]
  const guide = article.guideSlug ? getArticleBySlug(article.guideSlug) : undefined
  const sections = article.sections ?? [{ title: '', steps: article.steps }]
  const quickFixes = article.sections ? HELP_ARTICLES.filter(({ guideSlug }) => guideSlug === article.slug) : []

  return (
    <>
      <Seo
        title={article.title}
        description={article.summary}
        path={`${SITE.paths.help}/${article.slug}`}
      />
      <article className="site-container py-14 sm:py-20">
        <nav className="text-sm text-slate-500">
          <Link to={SITE.paths.help} className="hover:text-white">
            Help Center
          </Link>
          <span className="mx-2">/</span>
          <span>{category?.title ?? 'Article'}</span>
        </nav>

        <header className="mt-6 max-w-3xl">
          <h1 className="font-display text-3xl font-bold text-white sm:text-4xl">
            {article.title}
          </h1>
          <p className="mt-4 text-base text-slate-400">{article.summary}</p>
          {guide ? (
            <p className="mt-4 text-sm text-slate-400">
              Full guide{' · '}
              <Link to={`${SITE.paths.help}/${guide.slug}`} className="text-glow-magenta hover:underline">
                {guide.title}
              </Link>
            </p>
          ) : null}
        </header>

        {!article.omitScreenshot ? (
          <div className="mt-8 max-w-3xl">
            <ScreenshotFrame shot={shot} alt={`SlipUpClipz — ${article.screenshotLabel}`} />
          </div>
        ) : null}

        <div className="mt-10 max-w-3xl space-y-8">
          {sections.map(({ title, steps }) => (
            <div key={title}>
              {title ? <h2 className="mb-4 font-display text-lg font-semibold text-white">{title}</h2> : null}
              <ol className="list-decimal space-y-4 pl-5 text-sm leading-relaxed text-slate-300 sm:text-base">
                {steps.map((step) => (
                  <li key={step} className="pl-2">{step}</li>
                ))}
              </ol>
            </div>
          ))}
        </div>

        {RELATED_TOOLS[article.slug]?.length ? (
          <ul className="mt-8 space-y-2 text-sm">
            {RELATED_TOOLS[article.slug].map((tool) => (
              <li key={tool.path}><Link to={tool.path} className="text-glow-magenta underline">{tool.label}</Link></li>
            ))}
          </ul>
        ) : null}

        {article.slug === 'ai-voice-cloning' ? (
          <p className="mt-8 text-sm text-slate-400">
            <Link to={`${SITE.paths.features}#ai-voice`} className="text-glow-magenta hover:underline">
              View the AI Clone walkthrough screenshots
            </Link>
          </p>
        ) : null}

        {article.tips?.length ? (
          <div className="mt-8 max-w-3xl rounded-xl border border-ink-border bg-ink-raised/70 p-5">
            <h2 className="font-display text-lg font-semibold text-white">Tips</h2>
            <ul className="mt-3 space-y-2 text-sm text-slate-400">
              {article.tips.map((tip) => (
                <li key={tip}>{tip}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {!!quickFixes.length && (
          <section className="mt-10 max-w-3xl" aria-labelledby="quick-fixes">
            <h2 id="quick-fixes" className="font-display text-lg font-semibold text-white">Related quick fixes</h2>
            <ul className="mt-3 space-y-2 text-sm">
              {quickFixes.map(({ slug, title }) => (
                <li key={slug}><Link to={SITE.paths.help + '/' + slug} className="text-glow-magenta underline">{title}</Link></li>
              ))}
            </ul>
          </section>
        )}

        <div className="max-w-3xl">
          <StillNeedHelp />
        </div>
      </article>
    </>
  )
}
