import { useRef } from 'react'
import { useHydrated } from './lib/useHydrated'
import { matchPath, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom'
import { Layout } from './components/Layout'
import { ChangelogPage } from './pages/ChangelogPage'
import { ContactPage } from './pages/ContactPage'
import { DownloadPage } from './pages/DownloadPage'
import { FaqPage } from './pages/FaqPage'
import { FeaturesPage } from './pages/FeaturesPage'
import { HelpArticlePage } from './pages/HelpArticlePage'
import { HelpPage } from './pages/HelpPage'
import { HomePage } from './pages/HomePage'
import { HowItWorksPage } from './pages/HowItWorksPage'
import { NotFoundPage } from './pages/NotFoundPage'
import { PricingPage } from './pages/PricingPage'
import { deferredPages } from './deferredPages'
import { SITE } from './config/site'
import { getArticleBySlug, HELP_REDIRECTS } from './data/helpArticles'

export { preloadDeferredPage } from './deferredPages'

function getHelpRedirect(slug: string) {
  return HELP_REDIRECTS.find(({ alias }) => alias === slug.toLowerCase())
}

function HelpArticleRoute() {
  const { slug = '' } = useParams()
  const { search } = useLocation()
  const redirect = getHelpRedirect(slug)
  if (redirect) {
    const [pathname, hash] = redirect.path.split('#')
    return <Navigate to={{ pathname, search, hash: '#' + hash }} replace />
  }

  const article = getArticleBySlug(slug)
  return article ? <HelpArticlePage article={article} /> : <NotFoundPage />
}

export function App({ prerenderedPath }: { prerenderedPath?: string }) {
  const location = useLocation()
  const requestedPath = useRef(location.pathname)
  const hydrated = useHydrated()
  const oldHelpSlug = matchPath(`${SITE.paths.help}/:slug`, location.pathname)?.params.slug
  const onPrerendered404 = prerenderedPath === '/404' && location.pathname === requestedPath.current &&
    !(oldHelpSlug && getHelpRedirect(oldHelpSlug))
  // Match the static document on the first render. Query-dependent content uses the live URL after hydration.
  const routeLocation = {
    ...location,
    pathname: !hydrated || onPrerendered404 ? prerenderedPath ?? location.pathname : location.pathname,
    search: hydrated ? location.search : '',
  }

  return (
    <Routes location={routeLocation}>
      <Route element={<Layout />}>
        <Route path={SITE.paths.home} element={<HomePage />} />
        <Route path={SITE.paths.features} element={<FeaturesPage />} />
        <Route path={SITE.paths.howItWorks} element={<HowItWorksPage />} />
        <Route path={SITE.paths.pricing} element={<PricingPage />} />
        <Route path={SITE.paths.download} element={<DownloadPage />} />
        <Route path={SITE.paths.help} element={<HelpPage />} />
        <Route path={`${SITE.paths.help}/:slug`} element={<HelpArticleRoute />} />
        <Route path={SITE.paths.contact} element={<ContactPage />} />
        <Route path={SITE.paths.faq} element={<FaqPage />} />
        <Route path={SITE.paths.changelog} element={<ChangelogPage />} />
        <Route path={SITE.paths.privacy} Component={deferredPages[SITE.paths.privacy].Page} />
        <Route path={SITE.paths.tools} Component={deferredPages[SITE.paths.tools].Page} />
        <Route path={SITE.paths.audioTrimmer} Component={deferredPages[SITE.paths.audioTrimmer].Page} />
        <Route path={SITE.paths.microphoneTest} Component={deferredPages[SITE.paths.microphoneTest].Page} />
        <Route path={SITE.paths.discordSetup} Component={deferredPages[SITE.paths.discordSetup].Page} />
        <Route path={SITE.paths.terms} Component={deferredPages[SITE.paths.terms].Page} />
        <Route path={SITE.paths.refund} Component={deferredPages[SITE.paths.refund].Page} />
        <Route path={SITE.paths.cookies} Component={deferredPages[SITE.paths.cookies].Page} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  )
}
