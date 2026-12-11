import { Link } from 'react-router-dom'
import { ScreenshotFrame } from '../components/ScreenshotFrame'
import { Seo } from '../components/Seo'
import type { HelpArticle } from '../data/helpArticles'

const topicLink = 'text-glow-magenta underline underline-offset-2'

export function HelpArticlePage({ article }: { article: HelpArticle }) {
  const path = `/help/${article.slug}`
  return (
    <>
      <Seo title={article.title} description={article.summary} path={path} />
      <article className="site-container py-14 sm:py-20">
        <Link to="/help" className={topicLink}>Help Center</Link>
        <header className="mt-6 max-w-3xl">
          <h1 className="font-display text-3xl font-bold text-white sm:text-4xl">{article.title}</h1>
          <p className="mt-4 text-base text-slate-400">{article.summary}</p>
        </header>

        {article.sections.length > 1 && (
          <nav aria-label="In this guide" className="mt-6 max-w-3xl">
            <h2 className="font-semibold text-white">In this guide</h2>
            <ul className="mt-2 space-y-1 text-sm">
              {article.sections.map(({ id, title }) => (
                <li key={id}><Link to={`${path}#${id}`} className={topicLink}>{title}</Link></li>
              ))}
            </ul>
          </nav>
        )}

        <div className="mt-10 max-w-3xl space-y-8">
          {article.sections.map(({ id, title, steps, screenshot }) => (
            <section key={id} aria-labelledby={id}>
              <h2 id={id} className="mb-4 scroll-mt-24 font-display text-xl font-semibold text-white">{title}</h2>
              <ol className="list-decimal space-y-3 pl-5 text-sm leading-relaxed text-slate-300 sm:text-base">
                {steps.map((step) => <li key={step} className="pl-2">{step}</li>)}
              </ol>
              {screenshot && <div className="mt-4"><ScreenshotFrame {...screenshot} /></div>}
            </section>
          ))}
        </div>

        <ul className="mt-8 space-y-2 text-sm">
          {article.links.map(({ path: href, label }) => (
            <li key={href}>
              {href.startsWith('/') ? <Link to={href} className={topicLink}>{label}</Link> :
                <a href={href} className={topicLink}>{label}</a>}
            </li>
          ))}
        </ul>
      </article>
    </>
  )
}
