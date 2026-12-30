/**
 * Structured SlipUpClipz support knowledge for the AI assistant.
 * Keep this factual. Do not invent features that are not shipped.
 */

const PRODUCT = {
  name: 'SlipUpClipz',
  platform: 'Windows only (Electron desktop app)',
  website: 'https://slipupclipz.com',
  supportEmail: 'slipupclipz@gmail.com',
  overview: [
    'SlipUpClipz is a Windows Electron desktop app focused on audio, not video clipping.',
    'It continuously maintains a replay audio buffer of recent audio.',
    'Users capture recent audio with an in-app button or a configurable hotkey.',
    'Captured clips are saved to the in-app Clips library.',
    'Clips can be trimmed, renamed, deleted, previewed, and assigned to soundboard pads.',
    'Main app pages include Clips, Soundboard, Settings, and Help.',
  ],
}

const FREE_FEATURES = [
  'Instant replay audio clipping',
  'Recording, trimming, and clip library',
  '7 soundboard pads',
  'Global hotkeys',
  'VB-Audio Virtual Cable routing',
  'Start with Windows',
  'Voice effects',
  'Hear Myself',
  'Minimize to tray',
  'Existing soundboard functionality, including imports, pad volume, and Stop All',
]

const PRO_FEATURES = [
  'Everything in Free',
  '50 soundboard pads',
  'Pro Cut',
  'Local AI Voice Clip Cloning on the v0.1.6 Windows installer',
  'Voice cloning from a 0.8–7 second reference when the speaker has given permission',
  'Generate one clip, preview it, save it, and use Generate Again to repeat that request',
  'The voice engine is a separate Pro download from Settings and needs a compatible NVIDIA GPU',
  'New installs and repairs of the voice engine are temporarily paused while an updated version is prepared, including for new Pro purchases. Already installed engines keep working and should not be removed. There is no return date; do not guess one',
  'The current Microsoft Store release does not include AI Voice Cloning',
  'Do not claim cloning works on every GPU, matches the speaker perfectly, or has no performance cost',
  'English is the only language tested well enough to advertise',
]

const PRICING = {
  proPrice: '$4.99 per year',
  billing: 'Annual subscription',
  cancelNote:
    'Customers cancel renewal on the pricing page or in Settings, License, without the app. They enter the license key and checkout email, or request a one-time email link if the key is lost. Canceling stops the next renewal and Pro stays through the paid period. A full refund of the current year ends Pro and cancels future charges. A partial refund does not. Removing the license from a PC does not cancel billing. About 15 to 45 days before renewal, an email states the renewal date, amount, and how to cancel. Do not invent a different cancellation process.',
  licenseDelivery:
    'After a successful purchase, a license key is emailed automatically. Never invent or generate license keys.',
}

const AFFILIATES = [
  'The regular Pro purchase is an annual Stripe subscription. The advertised price is $4.99 per year. Do not change that price in conversation. Checkout shows the exact charge.',
  'A $1 first-year thank-you is available after someone completes the feedback survey on the pricing page. Do not tell the visitor the promotion code. Direct them to Take the Survey & Save $1.',
  'The thank-you applies only to a new website Stripe subscription. It does not apply to Microsoft Store purchases. Later yearly renewals stay at the normal annual price.',
  'The introductory discount cannot be applied twice on the same checkout. Do not tell a customer to stack it.',
  'Do not say the first-year discount is live on the public site until Stripe has the duration-once $1 coupon and its promotion code configured. Until then, regular-price checkout still works.',
  'If a customer already has a promotion code from someone else, they can type it on the Stripe Checkout page. Do not recite that code. Do not invent any other creator code.',
]

const ASSISTANT_RULES = [
  'Give direct step-by-step troubleshooting rather than only linking to Help.',
  'Ask one useful clarifying question when the problem is unclear.',
  'Refer to exact page names such as Settings, Clips, Soundboard, and Help when appropriate.',
  'Use short paragraphs and numbered steps.',
  'Remember recent messages in the same support conversation.',
  'Do not hallucinate features.',
  'If the knowledge base does not contain the answer, say so honestly.',
  'Suggest contacting support for account, billing, purchase, license, or unresolved technical issues.',
  'Do not pretend you can view the user computer.',
  'Do not claim an issue is fixed unless the user confirms it.',
  'Never invent license keys or claim payment succeeded without evidence.',
  'Never reveal the survey promotion code. Point people to the pricing-page survey instead.',
]

function section(title, lines) {
  return [`=== ${title} ===`, ...lines.map((line) => `- ${line}`)].join('\n')
}

function buildKnowledgeContext() {
  return [
    section('PRODUCT OVERVIEW', PRODUCT.overview.concat([`Platform: ${PRODUCT.platform}`])),
    section('FREE FEATURES', FREE_FEATURES),
    section(
      'PRO FEATURES AND BILLING',
      PRO_FEATURES.concat([
        `Price: ${PRICING.proPrice}`,
        PRICING.billing,
        PRICING.cancelNote,
        PRICING.licenseDelivery,
      ]),
    ),
    section('AFFILIATE / CREATOR CODES', AFFILIATES),
    section('ASSISTANT BEHAVIOR', ASSISTANT_RULES),
    `Support email: ${PRODUCT.supportEmail}`,
    `Website: ${PRODUCT.website}`,
  ].join('\n\n')
}

module.exports = {
  PRODUCT,
  FREE_FEATURES,
  PRO_FEATURES,
  PRICING,
  buildKnowledgeContext,
}
