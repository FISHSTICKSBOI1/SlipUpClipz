import { lazy, Suspense } from 'react'
import type { ComponentType } from 'react'
import { SITE } from './config/site'

function deferredPage(load: () => Promise<ComponentType>) {
  let resolved: ComponentType | undefined
  let pending: Promise<ComponentType> | undefined

  function preload() {
    pending ??= load().then((component) => {
      resolved = component
      return component
    })
    return pending
  }

  const LazyPage = lazy(async () => ({ default: await preload() }))
  function Page() {
    const Component = resolved ?? LazyPage
    return (
      <Suspense fallback={<p className="site-container py-14" role="status">Loading page…</p>}>
        <Component />
      </Suspense>
    )
  }
  return { Page, preload }
}

export const deferredPages = {
  [SITE.paths.terms]: deferredPage(() => import('./pages/TermsPage').then((m) => m.TermsPage)),
  [SITE.paths.refund]: deferredPage(() => import('./pages/RefundPage').then((m) => m.RefundPage)),
  [SITE.paths.cookies]: deferredPage(() => import('./pages/CookiesPage').then((m) => m.CookiesPage)),
  [SITE.paths.privacy]: deferredPage(() => import('./pages/PrivacyPage').then((m) => m.PrivacyPage)),
  [SITE.paths.tools]: deferredPage(() => import('./tools/ToolsPage').then((m) => m.ToolsPage)),
  [SITE.paths.audioTrimmer]: deferredPage(() => import('./tools/AudioTrimmerPage').then((m) => m.AudioTrimmerPage)),
  [SITE.paths.microphoneTest]: deferredPage(() => import('./tools/MicrophonePage').then((m) => m.MicrophonePage)),
  [SITE.paths.discordSetup]: deferredPage(() => import('./tools/DiscordSetupPage').then((m) => m.DiscordSetupPage)),
}

export function preloadDeferredPage(pathname: string) {
  const route = pathname.replace(/\/+$/, '').toLowerCase()
  if (Object.hasOwn(deferredPages, route)) {
    return deferredPages[route as keyof typeof deferredPages].preload()
  }
}
