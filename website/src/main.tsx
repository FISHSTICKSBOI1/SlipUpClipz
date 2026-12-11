import { StrictMode } from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { App, preloadDeferredPage } from './App'
import './index.css'

const root = document.getElementById('root')!
const prerenderedPath = root.dataset.prerenderedPath
const app = (
  <StrictMode>
    <BrowserRouter>
      <App prerenderedPath={prerenderedPath} />
    </BrowserRouter>
  </StrictMode>
)

function mount() {
  if (prerenderedPath) hydrateRoot(root, app)
  else createRoot(root).render(app)
}

const initialPage = preloadDeferredPage(prerenderedPath ?? window.location.pathname)
if (initialPage) void initialPage.then(mount).catch((error: unknown) => {
  // Keep the static page readable and expose the failure without hydrating different markup.
  console.error('Could not load the interactive page', error)
  const notice = document.createElement('p')
  notice.className = 'site-container py-4'
  notice.setAttribute('role', 'alert')
  notice.textContent = 'Interactive controls could not load. Reload the page to try again.'
  root.before(notice)
})
else mount()
