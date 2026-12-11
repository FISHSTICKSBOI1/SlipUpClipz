import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Seo } from '../components/Seo'
import { SITE } from '../config/site'
import toolStyles from './tools.css?url'

type ToolLayoutProps = {
  title: string
  description: string
  path: string
  children: ReactNode
}

export function ToolLayout({ title, description, path, children }: ToolLayoutProps) {
  return (
    <>
      <link rel="stylesheet" href={toolStyles} precedence="default" />
      <Seo title={title} path={path} description={description} />
      <article className="site-container section-space tool-page">
        {path !== SITE.paths.tools && <Link className="tool-link tool-back" to={SITE.paths.tools}>All browser tools</Link>}
        <header className="tool-header">
          <h1>{title}</h1>
          <p>{description}</p>
        </header>
        {children}
      </article>
    </>
  )
}
