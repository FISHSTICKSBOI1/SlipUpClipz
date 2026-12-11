import { HELP_ARTICLES } from './helpArticles'
import { SITE } from '../config/site'

export function buildSupportKnowledgePayload() {
  return {
    version: SITE.currentVersion,
    supportEmail: SITE.supportEmail,
    helpCenterPath: SITE.paths.help,
    contactPath: SITE.paths.contact,
    websiteUrl: SITE.websiteUrl,
    articles: HELP_ARTICLES.map(({ slug, title, summary, sections }) => ({
      path: `${SITE.paths.help}/${slug}`,
      title,
      summary,
      sections: sections.map(({ id, title: sectionTitle, steps }) => ({
        id, title: sectionTitle, steps,
      })),
    })),
  }
}

export function formatSupportKnowledgeContext(payload: ReturnType<typeof buildSupportKnowledgePayload>): string {
  const lines = ['=== Help Center guides and topics ===']
  for (const article of payload.articles) {
    lines.push('', `## ${article.title}`, article.summary)
    for (const section of article.sections) {
      lines.push(`### ${section.title} (${payload.websiteUrl}${article.path}#${section.id})`)
      section.steps.forEach((step, index) => lines.push(`${index + 1}. ${step}`))
    }
  }
  return lines.join('\n')
}
