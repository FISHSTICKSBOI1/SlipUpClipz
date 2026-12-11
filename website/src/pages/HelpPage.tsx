import { useState } from 'react'
import { Link } from 'react-router-dom'
import { AiSupportAssistant } from '../components/AiSupportAssistant'
import { Seo } from '../components/Seo'
import { HELP_ARTICLES, HELP_GUIDES, type HelpArticle } from '../data/helpArticles'

const standaloneArticles = HELP_ARTICLES.filter((article) => !HELP_GUIDES.includes(article))
const searchTopics = HELP_ARTICLES.flatMap((article) => article.sections.map((section) => ({
  title: section.title,
  guide: article.title,
  path: `/help/${article.slug}#${section.id}`,
  text: searchWords([
    article.title, section.title, ...(section.aliases ?? []), ...section.steps,
  ].join(' ')),
})))

function searchWords(value: string) {
  return value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

function ArticleCards({ articles }: { articles: HelpArticle[] }) {
  return (
    <ul className="mt-5 grid gap-3 md:grid-cols-2">
      {articles.map((article) => (
        <li key={article.slug}>
          <Link
            to={`/help/${article.slug}`}
            className="block rounded-xl border border-ink-border bg-ink-panel/60 px-4 py-4 transition hover:border-glow-purple/50 hover:bg-ink-panel"
          >
            <span className="font-semibold text-white">{article.title}</span>
            <span className="mt-1 block text-sm text-slate-400">{article.summary}</span>
          </Link>
        </li>
      ))}
    </ul>
  )
}

export function HelpPage() {
  const [query, setQuery] = useState('')
  const words = searchWords(query)
  const matches = words.length
    ? searchTopics.filter(({ text }) => words.every((word) => text.some((term) => term.startsWith(word))))
    : []

  return (
    <>
      <Seo
        title="Help Center"
        description="Install guides, clipping fixes, Discord routing, voice effects, updates, and licensing help for SlipUpClipz."
        path="/help"
      />
      <section className="site-container py-14 sm:py-20">
        <h1 className="font-display text-3xl font-bold text-white sm:text-4xl">Help Center</h1>

        <div className="mt-6 max-w-xl">
          <label htmlFor="help-search" className="block font-semibold text-white">Search help topics</label>
          <input
            id="help-search"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="mt-2 w-full rounded-lg border border-ink-border bg-ink-panel p-3 text-white"
          />
          <p role="status" className="mt-2 text-sm text-slate-400">
            {words.length > 0 && (matches.length ? `${matches.length} matching topics` : 'No matching topics.')}
          </p>
          {!!matches.length && (
            <ul className="mt-2 space-y-3">
              {matches.map(({ title, guide, path }) => (
                <li key={path}>
                  <Link to={path} className="text-glow-magenta underline">{title}</Link>
                  <span className="block text-sm text-slate-400">{guide}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <section className="mt-8" aria-labelledby="help-guides">
          <h2 id="help-guides" className="font-display text-2xl font-bold text-white">Guides</h2>
          <ArticleCards articles={HELP_GUIDES} />
          <ArticleCards articles={standaloneArticles} />
        </section>

        <div className="mt-10"><AiSupportAssistant /></div>

        <div className="mt-8 flex flex-wrap gap-4 text-sm">
          <Link to="/changelog" className="text-glow-magenta underline">Release notes</Link>
          <Link to="/contact" className="text-glow-magenta underline">Contact support</Link>
        </div>
      </section>
    </>
  )
}
