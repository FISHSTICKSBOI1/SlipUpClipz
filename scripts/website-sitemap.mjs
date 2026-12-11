import { readFileSync, writeFileSync } from 'node:fs'
import ts from 'typescript'
import { SITE } from '../website/src/config/site.ts'
import { HELP_ARTICLES, HELP_REDIRECTS } from '../website/src/data/helpArticles.ts'

const appUrl = new URL('../website/src/App.tsx', import.meta.url)
const app = ts.createSourceFile('App.tsx', readFileSync(appUrl, 'utf8'), ts.ScriptTarget.Latest)
const paths = new Set()

function resolveRoutePath(expression) {
  if (ts.isStringLiteralLike(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression) && expression.expression.getText(app) === 'SITE.paths') {
    return SITE.paths[expression.name.text]
  }
  if (ts.isTemplateExpression(expression) && expression.templateSpans.length === 1) {
    const [span] = expression.templateSpans
    const value = resolveRoutePath(span.expression)
    if (value !== undefined) return `${expression.head.text}${value}${span.literal.text}`
  }
}

function collectRoutePaths(node) {
  if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(app) === 'Route') {
    const attribute = node.attributes.properties.find(
      (property) => ts.isJsxAttribute(property) && property.name.getText(app) === 'path',
    )
    const initializer = attribute?.initializer
    const expression = initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer
    const routePath = expression && resolveRoutePath(expression)

    if (routePath === `${SITE.paths.help}/:slug`) {
      for (const { slug } of HELP_ARTICLES) paths.add(`${SITE.paths.help}/${encodeURIComponent(slug)}`)
    } else if (routePath?.startsWith('/') && routePath !== '/404' && !/[:*?]/.test(routePath)) {
      paths.add(routePath)
    }
  }
  ts.forEachChild(node, collectRoutePaths)
}

collectRoutePaths(app)
if (!paths.size) throw new Error('No indexable routes found in website/src/App.tsx')

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
const entries = [...paths].map((routePath) => {
  const url = new URL(`${SITE.websiteUrl}${routePath}`).href
  return `  <url><loc>${url.replace(/[&<>"']/g, (character) => entities[character])}</loc></url>`
})
const sitemap = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...entries,
  '</urlset>',
  '',
].join('\n')

writeFileSync(new URL('../dist-website/sitemap.xml', import.meta.url), sitemap, 'utf8')

const redirectsFile = new URL('../dist-website/_redirects', import.meta.url)
const baseRules = readFileSync(new URL('../website/public/_redirects', import.meta.url), 'utf8')
const fallback = '/*  /404.html  404'
if (!baseRules.includes(fallback)) throw new Error('Missing catch-all 404 rule')
const articleRules = HELP_REDIRECTS.map(({ alias, path }) => `/help/${alias}  ${path}  301!`)
writeFileSync(redirectsFile, baseRules.replace(fallback, [...articleRules, fallback].join('\n')), 'utf8')
