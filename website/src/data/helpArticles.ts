import { VOICE_PAUSE } from './voicePause'
export type HelpSection = {
  id: string
  title: string
  steps: string[]
  aliases?: string[]
  screenshot?: { shot: 'onboarding'; alt: string }
}

export type HelpArticle = {
  slug: string
  title: string
  summary: string
  sections: HelpSection[]
  links: { path: string; label: string }[]
}

export const HELP_GUIDES: HelpArticle[] = [
  {
    slug: 'capture-trim-replay-first-clip',
    title: 'Capture, trim and replay your first clip',
    summary: 'Choose what the rolling buffer records, check a test clip and play the edited audio from a pad.',
    sections: [
      {
        id: 'choose-replay-source',
        title: 'Choose what to record',
        aliases: ['choosing-replay-audio-source'],
        steps: [
          'Open Clips and find Replay audio source. Choose Microphone for your voice, System audio for computer playback, or Virtual audio device for a signal already routed through a virtual cable.',
          'For Microphone, choose the device by name in the Microphone list. For Virtual audio device, choose the recording end of the cable in Virtual input device. The buffer records one source at a time. A mic and a game can appear together only if that source already carries both.',
        ],
      },
      {
        id: 'capture-test-clip',
        title: 'Capture and check a test clip',
        steps: [
          'Wait for Listening in Instant replay buffer. Capture starts automatically. If you stopped it from the Windows tray, open the SlipUpClipz tray menu and choose Start replay buffer.',
          'Say a phrase or play a sound through the selected source. Watch the live level and click Clip after the sound. Play the new item in Clip library to verify the recording. Buffer length controls how far back a clip can reach.',
        ],
      },
      {
        id: 'set-clip-hotkey',
        title: 'Set the Clip hotkey',
        aliases: ['setting-the-clip-hotkey'],
        steps: [
          'Under Clip hotkey, choose Record new hotkey, press your combination, and choose Save. The new binding should appear next to Clip.',
          'With the buffer listening, press it and confirm a new clip appears. If it works only with SlipUpClipz focused, check Global hotkeys in Settings.',
        ],
      },
      {
        id: 'trim-the-clip',
        title: 'Trim the clip',
        steps: [
          'Select Trim on the clip in Clip library. Drag the waveform handles around the part you want to keep, then use Play to check both edges. Choose Save trimmed clip when it sounds right.',
          'With Pro, use Cut to set a range within the clip. Choose Remove Selection and listen across the join. Save as new clip writes the result alongside the original.',
        ],
      },
      {
        id: 'play-from-a-pad',
        title: 'Play it from the soundboard',
        steps: [
          'In Soundboard, select an empty Pad and choose the saved clip in Add clip to pad. Use the pad’s Play button to check the result. If the pad shows playback but you hear silence, check where Soundboard Output is sending it.',
        ],
      },
    ],
    links: [
      {
        path: '/help/fix-silent-clips-system-audio-and-hotkeys',
        label: 'Fix capture, playback or shortcut problems',
      },
      {
        path: '/tools/audio-trimmer',
        label: 'Trim an audio file in your browser',
      },
    ],
  },
  {
    slug: 'route-discord-audio-and-fix-echo',
    title: 'Route mic and soundboard audio into Discord and fix echo',
    summary: 'Set up the cable and test pads and speech separately when Discord hears only one source or hears you twice.',
    sections: [
      {
        id: 'install-virtual-cable',
        title: 'Install VB-Audio Virtual Cable',
        aliases: ['installing-vb-audio-virtual-cable'],
        steps: [
          'Install VB-Audio Virtual Cable from the official download linked below. Reopen SlipUpClipz and confirm Windows lists CABLE Input as a playback device and CABLE Output as a recording device.',
          'Keep normal Windows playback on your headphones. The cable passes whatever enters its playback end to its recording end, so sending your whole desktop there would also feed those sounds to Discord.',
        ],
      },
      {
        id: 'select-soundboard-output',
        title: 'Send Soundboard pads to the cable',
        aliases: ['selecting-virtual-device-in-slipupclipz'],
        steps: [
          'On Soundboard, choose CABLE Input under Output. If the option is missing, check that Windows recognizes the cable’s playback device.',
          'Play a pad and check Discord’s input with the next section. Replay audio source controls what Clips records. Soundboard Output controls where the pads play.',
        ],
      },
      {
        id: 'select-discord-input',
        title: 'Select Discord’s input and test both sources',
        aliases: ['selecting-virtual-microphone-in-discord'],
        steps: [
          'In Discord, open User Settings → Voice & Video and set Input Device to CABLE Output (VB-Audio Virtual Cable). Use your headphones for Discord playback.',
          'Trigger a pad and check Discord’s input. If it hears the pad but misses your voice, add the live mic below. Test one phrase and one pad separately in a private call.',
        ],
      },
      {
        id: 'mix-live-microphone',
        title: 'Add the live mic to the pads',
        aliases: ['mixing-live-mic-and-soundboard'],
        steps: [
          'For a first-time setup, select the physical mic by name in the Microphone list on Clips. If the voice-chat route was set up before, it can retain its own microphone selection. A working capture meter alone does not verify the mic feeding the call.',
          'In Soundboard, choose your headphones under Output first, then select CABLE Input. Turn on Microphone in Live audio mixer if it is off. Check for Microphone is going to voice chat. If the route is unavailable, check that the mic, headphones and cable are present.',
          'Adjust Mic volume or Soundboard volume if one source drowns out the other. Verify both again in Discord. Voice Effects are paused while the voice-chat route is active.',
        ],
      },
      {
        id: 'monitor-in-headphones',
        title: 'Monitor your mic with Hear myself',
        aliases: ['using-hear-myself'],
        steps: [
          'Choose supported headphones by name under Soundboard Output for local monitoring. If you use the voice-chat route, select the headphones before selecting CABLE Input so the app has a separate local destination.',
          'Turn on Hear myself and speak to confirm you hear your mic locally. Check Discord separately to confirm what reaches the call.',
        ],
      },
      {
        id: 'remove-echo',
        title: 'Remove echo or doubled audio',
        aliases: ['troubleshooting-echo-or-doubled-audio'],
        steps: [
          'Use headphones so speaker playback cannot feed the mic. Turn off Hear myself and end any Discord mic test. If the second copy disappears locally, re-enable only the monitor you want.',
          'If other people still hear doubled audio, confirm Discord receives CABLE Output and sends its playback to your headphones. Playback sent to CABLE Input can loop back into the call. Retest with one spoken phrase and one pad.',
        ],
      },
    ],
    links: [
      {
        path: 'https://vb-audio.com/Cable/',
        label: 'Official VB-Audio Virtual Cable download',
      },
      {
        path: '/tools/discord-setup',
        label: 'Find your Discord setup steps',
      },
    ],
  },
  {
    slug: 'fix-silent-clips-system-audio-and-hotkeys',
    title: 'Fix silent clips, pad playback and hotkeys',
    summary: 'Find out whether the problem starts at capture, in the audio file, at the playback device or at the shortcut.',
    sections: [
      {
        id: 'clip-does-not-save',
        title: 'Check whether Clip saves a file',
        aliases: ['clip-button-does-nothing'],
        steps: [
          'In Clips, look for Listening. If the tray menu shows Start replay buffer, select it. Wait for a signal and click Clip on-screen after it plays. Clip is unavailable while capture is inactive, a microphone test is in progress or a save is running.',
          'If the app says Nothing in the replay buffer yet, keep the source playing briefly and try again. Confirm a new entry appears in Clip library. If clicking works but the shortcut fails, go to the hotkey check below.',
        ],
      },
      {
        id: 'clip-has-no-audio',
        title: 'Find the source of a silent clip',
        aliases: ['clip-has-no-audio'],
        steps: [
          'Check Active source under Replay audio source. Speak or play a sound and watch the meter for that source. If it stays flat, use the mic or playback checks below to find where the signal is missing.',
          'When the meter moves, save a fresh clip and play it from Clip library. If the same file plays there but its pad is silent, check Soundboard Output and Pad volume.',
        ],
      },
      {
        id: 'fix-microphone-capture',
        title: 'Fix a silent clip or the wrong microphone',
        aliases: ['wrong-microphone-selected'],
        steps: [
          'In Clips, choose Microphone under Replay audio source, then choose your headset or desk mic by name in the Microphone list. If the list says Saved microphone unavailable, reconnect that mic or select an available one.',
          'If access is denied, allow microphone access for desktop apps in Windows and reopen SlipUpClipz. Speak while watching Live input level. Use Test Microphone for a short test or save a fresh clip and play it back to verify the selected device.',
        ],
      },
      {
        id: 'restore-system-audio',
        title: 'Restore game or Discord playback in clips',
        aliases: ['system-audio-not-captured'],
        steps: [
          'Choose System audio under Replay audio source if it is available. Play something you can hear from the app you want to record and check Live system audio level. Save and play a fresh clip to check that source.',
          'If System audio is unavailable and you have a virtual cable carrying audio, choose Virtual audio device and pick the recording end under Virtual input device. Check Live audio level. A cable with no signal sent to it still produces silence.',
        ],
      },
      {
        id: 'fix-hotkeys',
        title: 'Get the Clip or pad hotkey working',
        aliases: ['hotkey-does-not-work'],
        steps: [
          'Try the on-screen Clip or pad Play button first. If it works, check the assigned keys under Clip hotkey in Clips or Record hotkey on the Soundboard pad. Test with SlipUpClipz focused and leave any open text field first.',
          'Turn on Global hotkeys in Settings to use the shortcut with another app focused. If a combination works only in SlipUpClipz or clashes with another shortcut, try an unused combination and retest from the other app.',
        ],
      },
      {
        id: 'clip-decode-error',
        title: 'If the editor cannot decode a clip',
        aliases: ['could-not-decode-clip'],
        steps: [
          'If you see Could not decode this clip for editing, open Trim on a fresh recording or a known-good import. Check that the waveform loads and Play works on that second file.',
          'If the second file opens, the issue is specific to the first recording or import. Recapture the source or export a playable copy from the source app and reimport it.',
        ],
      },
      {
        id: 'soundboard-playback',
        title: 'Hear pads locally',
        aliases: ['soundboard-cannot-be-heard'],
        steps: [
          'If a pad shows playback but is silent locally, check Soundboard Output. If voice chat is active, use Stop in Live audio mixer for this local test, then select your headphones or Default Speakers under Output.',
          'Check Soundboard volume and Pad volume, then press the pad’s Play button. Confirm you hear it in the device you selected. Use the Discord routing guide if the pad works locally and you want others to hear it.',
        ],
      },
      {
        id: 'fix-imported-audio',
        title: 'Test an imported MP3 or WAV',
        aliases: ['imported-mp3-wav-will-not-play'],
        steps: [
          'Check that an existing pad plays first. Then try Import Audio on Soundboard with a known-good MP3 or WAV. Choose it from Add clip to pad on an empty pad and use Play. A file with the right extension can still contain audio the decoder cannot open.',
          'If the test import plays, export a fresh MP3 or WAV from the original source and import that copy. If every pad is silent, use the local playback check above.',
        ],
      },
      {
        id: 'stop-pad-playback',
        title: 'Stop all playing pads',
        aliases: ['stop-all-sounds'],
        steps: [
          'Choose Stop All on Soundboard to stop overlapping pad playback. Check that the progress indicators clear, then play one pad on its own. Mute the live mic separately with Microphone in Live audio mixer if needed.',
        ],
      },
      {
        id: 'adjust-pad-volume',
        title: 'Adjust one pad’s volume',
        aliases: ['adjusting-pad-volume'],
        steps: [
          'Find Pad volume on the affected pad and move its slider. Play that pad and another pad to compare levels. Use Soundboard volume in Live audio mixer if the whole board needs adjustment. Mic volume controls the live mic separately.',
        ],
      },
    ],
    links: [
      {
        path: '/help/route-discord-audio-and-fix-echo#select-soundboard-output',
        label: 'Send pads to Discord',
      },
      {
        path: '/tools/microphone-test',
        label: 'Check your microphone signal in the browser',
      },
    ],
  },
  {
    slug: 'ai-voice-cloning',
    title: 'Local AI Voice Clip Cloning setup and recovery',
    summary: 'Install the local engine, prepare a short reference and recover when generation fails.',
    sections: [
      {
        id: 'check-installer-and-gpu',
        title: 'Check the installer and GPU',
        steps: [
          'Use the direct Windows installer and activate Pro. The current Store release leaves out AI Voice Clip Cloning. The local engine requires a compatible NVIDIA GPU.',
          `${VOICE_PAUSE.title}. ${VOICE_PAUSE.body}`,
          'In Settings → AI Voice Clip Cloning, choose Install Voice Cloning. The engine downloads separately and needs space for both the archive and extraction. Wait for Voice Cloning is installed and ready before opening AI Clone.',
        ],
      },
      {
        id: 'set-reference-and-line',
        title: 'Set the reference and new line',
        steps: [
          'In Clips, choose AI Clone on a reference clip. The supported reference length is 0.8 to 7 seconds. Use Trim first if you need to isolate enough clear speech within that range.',
          'Confirm the speaker’s permission in the dialog. Check Exact words in the clip against the recording, then enter the new English line under What should the AI say? and choose Generate AI voice.',
        ],
      },
      {
        id: 'generate-preview-and-save',
        title: 'Preview and save a take',
        steps: [
          'Listen to AI-generated preview before saving. Use Generate Again to repeat the last successful request while the original reference remains available.',
          'Choose Save AI clip to library on the take you want. Play the new entry from Clip library to verify it saved. The source clip stays in the library.',
        ],
      },
      {
        id: 'recover-engine',
        title: 'Recover from an engine failure',
        steps: [
          'If the error offers Restart AI Engine, select it and retry once the engine is ready. For an invalid reference length or missing consent, fix that input before generating again.',
          'If installation failed, return to Settings → AI Voice Clip Cloning and check the setup problem shown there. Confirm the installed-and-ready message before retrying in Clips.',
        ],
      },
    ],
    links: [
      {
        path: '/#ai-voice-cloning',
        label: 'See the AI Clone walkthrough screenshots',
      },
    ],
  },
  {
    slug: 'installing-slipupclipz',
    title: 'Install and update SlipUpClipz on Windows',
    summary: 'Choose the Store or direct installer, revisit the guided tour and check whether an update has installed.',
    sections: [
      {
        id: 'install-on-windows',
        title: 'Choose your installer',
        steps: [
          'On Download, choose the Microsoft Store listing or Download for Windows. Run the Setup .exe if you chose the direct installer. When setup finishes, launch SlipUpClipz from Start.',
          'In Settings → Updates, check Current version and the update source. The Store install receives updates through Microsoft Store. The direct installer checks the signed GitHub release.',
        ],
      },
      {
        id: 'guided-tour',
        title: 'Take or restart the guided tour',
        aliases: ['first-time-guided-tour'],
        steps: [
          'Follow the highlights on first launch. At Choose a Clip hotkey, keep your displayed shortcut or use Record new hotkey, press the keys, and choose Save.',
          'If you skipped the tour or want to repeat it, open Settings → Help & Support and choose Restart Guided Tour. Confirm the tour overlay opens.',
        ],
        screenshot: {
          shot: 'onboarding',
          alt: 'Guided tour highlighting the Clip hotkey and Record new hotkey control',
        },
      },
      {
        id: 'check-for-updates',
        title: 'Check for an update',
        aliases: ['checking-for-updates'],
        steps: [
          'In Settings → Updates, read Current version. If the update source is Microsoft Store, choose Open Microsoft Store. Check for and apply updates through the Store.',
          'On the direct install, choose Check for Updates. If a newer version is available, wait for the download to complete. Compare Newer version with Current version before restarting.',
        ],
      },
      {
        id: 'restart-and-install',
        title: 'Apply a downloaded update',
        aliases: ['restarting-to-install'],
        steps: [
          'When the direct-install update prompt appears, choose Restart Now when you are ready to close the app. If you chose Later, return to Settings → Updates and choose Restart and Install.',
          'After the app reopens, check Current version against the downloaded version. The restart applies the downloaded update.',
        ],
      },
    ],
    links: [
      {
        path: '/download',
        label: 'Open the Windows download page',
      },
    ],
  },
  {
    slug: 'microphone-and-voice-effects',
    title: 'Choose your microphone and test live voice effects',
    summary: 'Find the right mic, compare processed and unprocessed speech, and check why effects may be paused.',
    sections: [
      {
        id: 'choose-microphone',
        title: 'Choose and verify your microphone',
        aliases: ['choosing-your-microphone'],
        steps: [
          'In Clips, choose your headset or desk mic by name in the Microphone list. For a mic-only capture test, select Microphone under Replay audio source. Check the device shown at Input device and speak while watching Live input level.',
          'A moving Clips meter verifies the input for capture. For a local Voice Effects test, use Hear myself with voice chat routing stopped. An existing voice-chat route can retain a separate mic selection.',
        ],
      },
      {
        id: 'enable-effects',
        title: 'Turn on live Voice Effects',
        aliases: ['enabling-voice-effects'],
        steps: [
          'On Soundboard, use Stop in Live audio mixer if voice chat routing is active. Select your headphones under Output, then enable Hear myself. In Voice Effects, turn on Enable Voice Effects and speak through the selected mic.',
          'Voice Effects process the live mic path. Use a spoken phrase for the comparison since pads play existing audio. The panel shows Voice effects are paused while voice chat routing is on when that route suppresses effects.',
        ],
      },
      {
        id: 'adjust-pitch-and-bass',
        title: 'Adjust Pitch and Bass',
        aliases: ['adjusting-pitch-and-bass'],
        steps: [
          'With effects on, move Pitch down for a deeper sound or up for a higher one. Adjust Bass separately to reduce or boost the low end.',
          'Repeat the same spoken phrase after changing each slider so you can compare the change. Reset restores defaults and turns effects off.',
        ],
      },
      {
        id: 'use-presets',
        title: 'Switch voice presets',
        aliases: ['using-voice-presets'],
        steps: [
          'Under Presets, choose Deep, Squeaky, Radio or Robot. Choosing one enables effects and loads its settings. Speak with Hear myself on and check the active preset above the sliders.',
          'Choose Normal while effects are on to load its values, or use Reset to switch effects off and clear your adjustments.',
        ],
      },
      {
        id: 'compare-delay-and-distortion',
        title: 'Check delay or distortion',
        aliases: ['reducing-delay-or-distortion'],
        steps: [
          'Repeat the same phrase with Enable Voice Effects on and off while keeping the same mic and headphones. If the effect is the only time you hear the problem, try a smaller Pitch or Bass change and compare again.',
          'If you hear two copies, turn off other mic monitoring and test with only Hear myself. If the problem occurs even with effects off, use Test Microphone in Clips to isolate the input before adjusting the Soundboard route.',
        ],
      },
    ],
    links: [
      {
        path: '/help/route-discord-audio-and-fix-echo#monitor-in-headphones',
        label: 'Set up headphone monitoring',
      },
      {
        path: '/help/fix-silent-clips-system-audio-and-hotkeys#fix-microphone-capture',
        label: 'Fix missing mic input',
      },
      {
        path: '/tools/microphone-test',
        label: 'Check your microphone signal in the browser',
      },
    ],
  },
  {
    slug: 'activating-pro',
    title: 'Activate Pro, move to another PC or recover access',
    summary: 'Use the purchase key, move a license that is already in use, or find the details needed to recover access.',
    sections: [
      {
        id: 'activate-pro',
        title: 'Activate with your license key',
        steps: [
          'With the PC online, open Settings → License. Paste the key from your purchase email in License key and select Activate Pro. Confirm the section says Pro activated.',
          'If activation says the key is on another computer, use the move steps below. A Pro key covers one computer at a time.',
        ],
      },
      {
        id: 'move-to-another-computer',
        title: 'Move Pro to another computer',
        aliases: ['moving-to-another-computer'],
        steps: [
          'If you still have the old PC online, open Settings → License there and choose Remove license from this device. On the new PC, enter the same key and choose Activate Pro.',
          'If the old PC is unavailable or its seat could not be released, select Activate Pro on the new PC. When the other-computer message appears, enter the original Purchase email and choose Email transfer code. Enter the emailed code under Transfer code and select Transfer to this computer. The code expires in 60 minutes.',
          'Check for Pro activated on the new PC. The transfer moves license access. Your clips stay on the PC where they were saved, and the paid period carries over.',
        ],
      },
      {
        id: 'restore-access',
        title: 'Recover a missing key or purchase email',
        aliases: ['restoring-access'],
        steps: [
          'Search the inbox you used at checkout for the SlipUpClipz purchase or license email. If the old PC still shows Pro activated, you can read the key in Settings → License there.',
          'If you cannot find the key or use the original Purchase email for a transfer, contact support with the purchase email if known and the approximate order date. After recovering your details, confirm Pro activated on the computer you want to use.',
        ],
      },
    ],
    links: [
      {
        path: '/contact',
        label: 'Contact support about a purchase',
      },
      {
        path: '/help/canceling-pro',
        label: 'Cancel Pro renewal',
      },
    ],
  },
]

export const HELP_ARTICLES: HelpArticle[] = [
  ...HELP_GUIDES,
  {
    slug: 'canceling-pro',
    title: 'Cancel Pro renewal',
    summary: 'Stop the next charge for a website subscription and check the last day of access.',
    sections: [
      {
        id: 'cancel-renewal',
        title: 'Turn off automatic renewal',
        steps: [
          'Open Manage subscription on Pricing, or open Settings → License and select Manage subscription in the desktop app.',
          'Enter the Pro key and the email address you used at Stripe Checkout. If the key is missing, enter the purchase email and choose Email me a cancellation link. The link expires in 60 minutes.',
          'In the Stripe billing page, cancel automatic renewal and confirm the end date shown there. Pro remains available through the period you already paid for. A full refund of that period ends Pro immediately and cancels future charges. A partial refund keeps the current access and renewal settings.',
          'For subscriptions bought through the Microsoft Store, manage renewal through Microsoft. The Stripe page handles website purchases.',
        ],
      },
    ],
    links: [
      {
        path: '/pricing#manage',
        label: 'Open Manage subscription',
      },
      {
        path: '/help/activating-pro#move-to-another-computer',
        label: 'Move your Pro license to another computer',
      },
    ],
  },
]

export const HELP_REDIRECTS = HELP_ARTICLES.flatMap(({ slug, sections }) =>
  sections.flatMap(({ id, aliases = [] }) =>
    aliases.map((alias) => ({ alias, path: `/help/${slug}#${id}` })),
  ),
)

export function getArticleBySlug(slug: string): HelpArticle | undefined {
  return HELP_ARTICLES.find((article) => article.slug === slug)
}
