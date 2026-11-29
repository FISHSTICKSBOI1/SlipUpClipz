import { SITE } from '../config/site'

type SeoProps = {
  title: string
  description: string
  path?: string
  noindex?: boolean
}

export function Seo({ title, description, path = '/', noindex = false }: SeoProps) {
  const fullTitle = title.includes('SlipUpClipz') ? title : `${title} · SlipUpClipz`
  const url = `${SITE.websiteUrl}${path}`

  return (
    <>
      <title>{fullTitle}</title>
      <meta name="description" content={description} />
      <link rel="canonical" href={url} />
      <meta property="og:title" content={fullTitle} />
      <meta property="og:description" content={description} />
      <meta property="og:url" content={url} />
      <meta property="og:image" content={`${SITE.websiteUrl}${SITE.ogImageUrl}`} />
      <meta name="twitter:title" content={fullTitle} />
      <meta name="twitter:description" content={description} />
      {noindex && <meta name="robots" content="noindex" />}
    </>
  )
}
