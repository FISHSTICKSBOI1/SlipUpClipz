import { Link } from 'react-router-dom'
import { SectionHeading } from '../components/SectionHeading'
import { Seo } from '../components/Seo'
import { SITE } from '../config/site'
import type { ReactNode } from 'react'

const PRIVACY_POLICY_EFFECTIVE_DATE = 'December 11, 2026'

export function PrivacyPage() {
  return (
    <>
      <Seo
        title="Privacy Policy"
        description="How SlipUpClipz handles clips on your PC, website feedback, Stripe purchases, license checks, and support messages."
        path={SITE.paths.privacy}
      />
      <LegalShell title="Privacy Policy" updated={`Effective date ${PRIVACY_POLICY_EFFECTIVE_DATE}`}>
        <p>
          SlipUpClipz is an independently developed app and website. This policy covers slipupclipz.com, the
          SlipUpClipz Windows app from the Microsoft Store, and the Windows edition downloaded from
          our website. For privacy questions, email{' '}
          <a href={`mailto:${SITE.supportEmail}`}>{SITE.supportEmail}</a> or use our{' '}
          <Link to={SITE.paths.contact}>Contact page</Link>.
        </p>

        <h2>Replay and your clips</h2>
        <p>
          When SlipUpClipz opens, replay starts listening to the selected audio source if it is
          available and Windows permits access. The microphone is the default. You can choose
          system sound, which can include games and calls, or a virtual audio input. Replay can
          keep listening when the window is minimized or closed to the tray. Recent audio stays in
          a rolling buffer in your PC&apos;s memory as older audio is overwritten. To stop listening
          and clear the buffer, right-click the SlipUpClipz tray icon and choose{' '}
          <strong>Stop replay buffer</strong>, or choose <strong>Quit</strong> to exit the app.
        </p>
        <p>
          Replay audio is saved to your local Clip Library only when you press <strong>Clip</strong>{' '}
          or use the clip hotkey. SlipUpClipz does not send replay audio or your clips to us during
          clipping or playback. Get permission before recording someone else&apos;s voice or playing
          it into a game or call. If you route soundboard clips through a virtual audio device to a
          chat app or game, that service and its participants may receive the audio.
        </p>
        <p>
          Imported clips, trim settings, soundboard pads, hotkeys, and preferences are stored in
          your Windows app profile. Delete saved clips in the Clip Library and remove exported
          files separately. To clear the local profile, quit SlipUpClipz and remove its app data,
          including any local migration backups. In the direct-download edition, the profile is{' '}
          <code>%APPDATA%\slipupclipz</code> and uninstalling leaves it on the PC. Contact support
          for help finding your Store edition profile. Depending on your Windows settings, Windows
          may back up the Store app&apos;s data, which can include saved clips, to your OneDrive.
          If you enable Windows OneDrive folder backup or sync, files you put in a backed-up or
          synced folder, such as exported clips, may be copied to your Microsoft account. Manage
          those copies in OneDrive.
        </p>

        <h2>Pro license and device transfers</h2>
        <p>
          To activate and check Pro, the app sends your license key over HTTPS to slipupclipz.com.
          Versions 0.1.6 and later also send a device identifier. The identifier comes from a hash
          of the Windows installation ID when available, with a randomly generated identifier saved
          locally as a fallback. We store which device holds the single Pro seat when a device
          identifier is used. The server returns your license status and the end of the current
          period, and the app saves the key and status on your PC. The app checks at launch and
          periodically while running, about every 12 hours in 0.1.5 and every 15 minutes in 0.1.6
          through 0.1.8. A validated license can work offline within its licensed period for up to
          seven days in 0.1.5 or 24 hours in 0.1.6 through 0.1.8 after its last successful check.
          Reopening the app does not restart that window. Older copies that do not send a device
          ID may still validate during a transition period.
        </p>
        <p>
          If your version supports in-app device transfers, you provide the purchase email and
          license key, and the app sends the destination device ID. Resend delivers a one-time
          code to the matching purchase email. The code expires after 60 minutes. To confirm, the
          app sends the code, key, and destination ID. We store a hash of the code with the key and
          device ID, and use hashes of the network address and email to limit requests. Removing
          a license clears it from the app&apos;s active settings. If your app supports device
          seats, it also attempts to release its seat. The purchase record remains.
        </p>

        <h2>Purchases and billing</h2>
        <p>
          Optional Pro licenses for either edition can be purchased on our website through Stripe
          Checkout. You enter card details on Stripe&apos;s site. Microsoft delivers the Store app
          and distributes Store updates. The website receives no Store payment details. For Stripe
          purchases, we receive your checkout email, transaction amounts, Stripe customer,
          subscription and payment identifiers, subscription status, and billing dates. We store
          these with your license in Netlify to issue Pro and handle renewals, cancellations, and
          refunds. If Stripe identifies a creator referral, we record it to account for
          commissions. Resend delivers license emails, billing management links, and renewal
          notices. To cancel a website subscription, use subscription management on the{' '}
          <Link to={SITE.paths.pricing}>pricing page</Link> or contact support. We use your
          purchase email to find your subscription and limit requests for management links using
          hashes of your email and network address.
        </p>

        <h2>Website survey and support</h2>
        <p>
          The pricing survey asks how you heard about SlipUpClipz, where you downloaded it, and,
          optionally, what we can improve. It does not ask for your name, email, or payment
          details. A hidden field screens automated submissions. We privately store answers,
          submission time, and the first eight characters of a salted network address hash in
          Netlify. A full salted hash and submission times help limit repeat requests. A submission
          ID helps us recognize retries of the same submission from the same network. A separate
          submission can still be saved.
        </p>
        <p>
          The contact form sends your name, email, subject, message, and any category, app version,
          Windows version, or diagnostic follow-up choice you provide. Resend delivers the message
          to support. In versions with an in-app bug report, it prepares text for you to submit
          yourself. It includes the app version and can include your platform, Free or Pro status,
          and voice cloning readiness. Please leave passwords, full license keys, card numbers,
          and private recordings out of messages.
        </p>
        <p>
          If you use the website&apos;s AI Support Assistant, we send OpenAI your question, recent
          messages in that chat, your page, the website&apos;s app version, and an indication of
          which plan your question concerns. The assistant limits repeat requests.
          SlipUpClipz&apos;s assistant does not save the conversation after responding.
        </p>

        <h2>Cookies, downloads and Local AI</h2>
        <p>
          The site loads Google Fonts. Google receives your network address and browser request
          information. Our website code contains an AdSense account tag and loads no ad or
          third-party analytics script. It sets no advertising, analytics, or login cookies. A
          successful survey submission tells your browser to expire the old{' '}
          <code>slipup_survey_claim</code> cookie. The discount does not depend on that cookie. The
          demo loads YouTube&apos;s privacy-enhanced player after you press play. YouTube, Stripe,
          and GitHub may set cookies when you use their services. See our{' '}
          <Link to={SITE.paths.cookies}>Cookie Policy</Link>.
        </p>
        <p>
          The website installer link sends you to GitHub Releases. The direct-download edition can
          contact GitHub to check for and download updates. Microsoft Store provides updates for
          the Store edition. The 0.1.5 Store app can also contact GitHub to check for and download
          an installer update. Downloads, purchases, and online license checks need an internet
          connection.
        </p>
        <p>
          The direct-download edition offers optional Local AI Voice Clip Cloning for Pro. Setup
          can download the runtime and models from downloads.slipupclipz.com. The app processes
          reference audio, transcripts, and text for generation on your PC. Generated audio stays
          on your PC. The Store edition does not offer Local AI. The website&apos;s voice demos
          play hosted sample files and do not use your microphone.
        </p>

        <h2>Sharing, retention and your choices</h2>
        <p>
          The services named above handle the information needed for those features under their
          own privacy policies. License requests use HTTPS. We have no fixed deletion date for
          records we hold, including survey answers. We delete records on request unless we need
          them for purchases, refunds, taxes, or disputes.
        </p>
        <p>
          To request access to, correction of, or deletion of information we hold, email{' '}
          <a href={`mailto:${SITE.supportEmail}`}>{SITE.supportEmail}</a>. We confirm who is asking
          before acting on the request and may ask for details to find your records. For records
          held independently by another service, contact that service.
        </p>
        <p>
          SlipUpClipz is not directed at children under 13. Please do not send children&apos;s
          personal information. We will post changes on this page and update the effective date.
          Related pages include our <Link to={SITE.paths.terms}>Terms</Link> and{' '}
          <Link to={SITE.paths.refund}>Refund Policy</Link>.
        </p>
      </LegalShell>
    </>
  )
}

export function LegalShell({
  title,
  updated,
  children,
}: {
  title: string
  updated?: string
  children: ReactNode
}) {
  return (
    <section className="site-container py-14 sm:py-20">
      <SectionHeading as="h1" eyebrow="Legal" title={title} description={updated} />
      <div className="prose-legal mt-10 max-w-3xl space-y-5 text-sm leading-relaxed text-slate-300 [&_a]:text-glow-magenta [&_a]:hover:underline [&_code]:text-slate-200 [&_h2]:mt-8 [&_h2]:font-display [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:text-white [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-5">
        {children}
      </div>
    </section>
  )
}
