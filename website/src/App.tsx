import { useRef, useSyncExternalStore } from 'react'
import { Route, Routes, useLocation, useParams } from 'react-router-dom'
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
import { CookiesPage } from './pages/CookiesPage'
import { PrivacyPage } from './pages/PrivacyPage'
import { RefundPage } from './pages/RefundPage'
import { TermsPage } from './pages/TermsPage'
import { SITE } from './config/site'
import { getArticleBySlug } from './data/helpArticles'

const subscribe = () => () => {}

function HelpArticleRoute() {
  const { slug = '' } = useParams()
  return getArticleBySlug(slug) ? <HelpArticlePage /> : <NotFoundPage />
}

export function App({ prerenderedPath }: { prerenderedPath?: string }) {
  const location = useLocation()
  const requestedPath = useRef(location.pathname)
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false)
  const onPrerendered404 = prerenderedPath === '/404' && location.pathname === requestedPath.current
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
        <Route path={SITE.paths.privacy} element={<PrivacyPage />} />
        <Route path={SITE.paths.terms} element={<TermsPage />} />
        <Route path={SITE.paths.refund} element={<RefundPage />} />
        <Route path={SITE.paths.cookies} element={<CookiesPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  )
}
