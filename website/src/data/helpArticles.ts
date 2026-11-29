export type HelpCategoryId =
  | 'getting-started'
  | 'clipping'
  | 'soundboard'
  | 'discord'
  | 'voice-effects'
  | 'updates'
  | 'ai-voice'

export type HelpArticle = {
  slug: string
  category: HelpCategoryId
  title: string
  summary: string
  steps: string[]
  tips?: string[]
  screenshotLabel: string
  omitScreenshot?: boolean
  sections?: { title: string; steps: string[] }[]
  guideSlug?: string
}

type HelpGuide = HelpArticle & { sections: NonNullable<HelpArticle['sections']> }

function defineGuide(guide: Omit<HelpGuide, 'steps'>): HelpGuide {
  // The support knowledge export uses the same steps as the article page.
  return { ...guide, steps: guide.sections.flatMap(({ steps }) => steps) }
}

export const HELP_CATEGORIES: { id: HelpCategoryId; title: string; description: string }[] = [
  {
    id: 'getting-started',
    title: 'Getting started',
    description: 'Install SlipUpClipz and take the first-launch tour.',
  },
  {
    id: 'clipping',
    title: 'Clipping problems',
    description: 'Empty clips, decode errors, and capture source issues.',
  },
  {
    id: 'soundboard',
    title: 'Soundboard problems',
    description: 'Playback, hotkeys, imports, Stop All, and pad volume.',
  },
  {
    id: 'discord',
    title: 'Discord and game setup',
    description: 'VB-Cable, virtual mic selection, mixing, and echo.',
  },
  {
    id: 'voice-effects',
    title: 'Voice effects',
    description: 'Presets, pitch, bass, and monitoring.',
  },
  {
    id: 'updates',
    title: 'Updates and licensing',
    description: 'Auto-updates, Pro activation, and moving PCs.',
  },
  {
    id: 'ai-voice',
    title: 'AI Voice Clip Cloning',
    description: 'Local English cloning in Pro, starting with v0.1.6.',
  },
]

export const HELP_GUIDES = [
  defineGuide({
    slug: 'capture-trim-replay-first-clip',
    category: 'getting-started',
    title: 'Capture, trim and replay your first clip',
    summary: 'Choose what the replay buffer records, save a test clip, and play it from a soundboard pad.',
    screenshotLabel: 'Clips page with the replay buffer and clip library',
    sections: [
      {
        title: 'Choose a replay source',
        steps: [
          'Open Clips and find Replay audio source. Choose System audio to save the playback mix coming through your headphones or speakers. If you can hear your game and Discord together, both can be part of that playback mix.',
          'Choose Microphone to capture your own voice and pick the microphone you want SlipUpClipz to record. The replay buffer records one source at a time. For your first clip, choose whether you want to hear your mic or the playback mix.',
        ],
      },
      {
        title: 'Capture and check a test clip',
        steps: [
          'Start the replay buffer. While it listens, say a short phrase for a microphone test or play some audio for a system test. The rolling buffer keeps the most recent audio available for Clip to save.',
          'Click Clip or press the assigned Clip hotkey after the sound you want to keep. To change the shortcut, select the Clip hotkey control and press the keys you want to use. Open the saved clip in the library and play it back to check the recording.',
        ],
      },
      {
        title: 'Trim the clip',
        steps: [
          'Open the clip in the waveform editor. Drag the start and end handles to keep the part you want, then preview the selection and save it. Pro Cut can also remove a section from the middle and save the edit as a new clip.',
        ],
      },
      {
        title: 'Play it from the soundboard',
        steps: [
          'Drop the trimmed clip onto a soundboard pad and click the pad to hear it. Assign a pad hotkey if you want to replay it from the keyboard. Use the pad’s volume control to adjust that clip, and enable global hotkeys in Settings if you want to trigger it while your game has focus.',
        ],
      },
    ],
  }),
  defineGuide({
    slug: 'route-discord-audio-and-fix-echo',
    category: 'discord',
    title: 'Route mic and soundboard audio into Discord and fix echo',
    summary: 'Send your microphone and pads through VB-Audio Virtual Cable, then check what you and your teammates hear.',
    screenshotLabel: 'Audio device and routing settings',
    sections: [
      {
        title: 'Set up the cable and mixer',
        steps: [
          'Install VB-Audio Virtual Cable from the official VB-Audio site and reboot if prompted. Check Windows sound devices for CABLE Input and CABLE Output. Connect your headphones and select them for Windows playback.',
          'In the SlipUpClipz Live Audio Mixer, choose your physical microphone for voice chat and set the routed output to VB-Cable (CABLE Input). This sends your live microphone and soundboard pads into the cable. If you use a processed microphone, select your physical mic as its source in the app that creates that processed device.',
        ],
      },
      {
        title: 'Select Discord’s input and test both sources',
        steps: [
          'In Discord, open User Settings → Voice & Video and set Input Device to CABLE Output (VB-Audio Virtual Cable). SlipUpClipz sends the mix to CABLE Input, and Discord receives it from CABLE Output. If you also route the mix into a game, select CABLE Output as that game’s microphone.',
          'Speak, then play a pad while you watch Discord’s input meter. Confirm both are audible in a private call. If a clip is louder than your voice, lower its per-pad volume and test again. If neither source reaches Discord, recheck CABLE Output there and the routed output in SlipUpClipz.',
        ],
      },
      {
        title: 'Remove echo or doubled audio',
        steps: [
          'If you hear yourself twice, use headphones and turn off Hear Myself on the Soundboard. In Windows sound settings, turn off Listen to this device for your microphone. If you want to hear your processed mic through Hear Myself, turn off any Discord mic test or monitoring while you use it.',
          'If teammates hear you twice, check that Discord and any game receiving the mix each use only CABLE Output as their mic. If the wrong mic feeds the cable, choose the correct device under Microphone for voice chat in SlipUpClipz, then turn the voice-chat preset on again.',
        ],
      },
    ],
  }),
  defineGuide({
    slug: 'fix-silent-clips-system-audio-and-hotkeys',
    category: 'clipping',
    title: 'Fix silent clips, missing system audio and hotkeys',
    summary: 'Use the on-screen Clip control to separate capture problems from shortcut problems, then test the source that is missing.',
    screenshotLabel: 'Clips page with the replay buffer and Clip control',
    sections: [
      {
        title: 'Check whether Clip saves a file',
        steps: [
          'Open Clips, confirm that a replay source is selected and check that the buffer is listening. Give it a second to collect audio, then click the on-screen Clip control while your chosen source is active. If nothing appears in the library, restart SlipUpClipz, start the buffer and repeat the test.',
          'If the button saves a clip, play it back. If it is silent, test the selected audio source using the steps below. If you can hear the clip and the hotkey still fails, check its binding and global hotkey settings.',
        ],
      },
      {
        title: 'Fix a silent microphone clip',
        steps: [
          'In Windows microphone privacy settings, allow microphone access. In SlipUpClipz, select the actual headset or desk microphone by name, and check that Replay audio source is set to microphone. Speak while watching the input meter, then record and play back a fresh clip.',
        ],
      },
      {
        title: 'Restore game or Discord playback in clips',
        steps: [
          'Select system or loopback audio as the replay source if it is available. Play something you can hear, such as music or a Discord call, while the buffer listens. Save a fresh clip and check for that sound in playback.',
          'If the test is silent, try turning off exclusive mode for the playback device in Windows sound settings and repeat it. If loopback capture is unavailable, try capturing a virtual cable mix or switch to Microphone for a mic-only clip.',
        ],
      },
      {
        title: 'Get the Clip or pad hotkey working',
        steps: [
          'Confirm the shortcut is assigned on the Clip control or the soundboard pad. Try it with SlipUpClipz focused, then enable global hotkeys in Settings and test it with the game or Discord focused. If that app uses the same keys, assign an unused combination and test again. Global hotkeys are available on Free.',
        ],
      },
      {
        title: 'If the editor cannot decode a clip',
        steps: [
          'Try opening a fresh capture. For an imported clip, test a known-good MP3 or WAV. Close other apps that might have the file open, then restart SlipUpClipz and try opening the clip again.',
        ],
      },
    ],
  }),
  defineGuide({
    slug: 'ai-voice-cloning',
    category: 'ai-voice',
    title: 'Local AI Voice Clip Cloning setup and recovery',
    summary: 'Check the Windows installer and NVIDIA GPU requirements, set up the local voice engine, and recover if it fails.',
    screenshotLabel: 'AI Clone dialog',
    omitScreenshot: true,
    sections: [
      {
        title: 'Check the installer and GPU',
        steps: [
          'Install the v0.1.6 Windows installer and activate Pro. Use the direct installer for this feature, since the current Microsoft Store release leaves it out. In Settings, install the voice engine as a separate download after activating Pro.',
          'The local engine requires a compatible NVIDIA GPU. Compatibility varies by card, and generation uses the GPU while it runs. English is the tested language for AI Voice Clip Cloning.',
        ],
      },
      {
        title: 'Set the reference and new line',
        steps: [
          'In Clips, choose AI Clone. Use a clear reference recording between 0.8 and 7 seconds from a speaker who has given permission. Enter the reference transcript and the new line you want spoken, then confirm the speaker’s permission in the dialog.',
        ],
      },
      {
        title: 'Generate, preview and save',
        steps: [
          'Generate one clip and listen to the preview before saving. Use the preview to judge how closely it sounds like the reference. Generate Again repeats the same request. When you have a take you want, choose Save AI clip to library. The new clip sits alongside the original in your library and is ready to use on a pad.',
        ],
      },
      {
        title: 'Recover from an engine failure',
        steps: [
          'If the engine fails, use Restart AI Engine in the AI Clone dialog, then try generating the clip again. If you close the dialog while generation is running, SlipUpClipz asks you to confirm before it stops.',
        ],
      },
    ],
  }),
]

export const HELP_ARTICLES: HelpArticle[] = [
  ...HELP_GUIDES,
  {
    slug: 'installing-slipupclipz',
    category: 'getting-started',
    title: 'Installing SlipUpClipz',
    summary: 'Install from the Microsoft Store or the Windows installer.',
    screenshotLabel: 'Installer welcome screen',
    steps: [
      'Choose an installation option: Microsoft Store (recommended for easiest updates) or the direct Windows installer from the Download page / GitHub Releases.',
      'Microsoft Store: open the SlipUpClipz listing and select Get / Install.',
      'Direct download: download the latest SlipUpClipz Setup .exe, then run it. If SmartScreen appears, choose More info → Run anyway when you trust the source.',
      'Follow any installer prompts and finish installation.',
      'Launch SlipUpClipz from the Start Menu or desktop shortcut.',
    ],
    tips: [
      'Both versions include the clipping and soundboard app and can activate a website Pro license. AI Voice Cloning is in the v0.1.6 Windows installer. The current Microsoft Store release does not include it.',
      'Store installs receive updates through Microsoft Store; direct installs can update via the in-app updater when available.',
    ],
  },
  {
    slug: 'first-time-guided-tour',
    category: 'getting-started',
    title: 'First-time guided tour',
    summary: 'Walk through the in-app tour after your first launch.',
    screenshotLabel: 'Onboarding tour overlay',
    steps: [
      'Open SlipUpClipz for the first time.',
      'Follow the guided highlights for Clips, Soundboard, and Settings.',
      'You can restart the tour later from Settings → Help & Support.',
    ],
  },
  {
    slug: 'choosing-your-microphone',
    guideSlug: 'capture-trim-replay-first-clip',
    category: 'getting-started',
    title: 'Choosing your microphone',
    summary: 'Pick the physical mic SlipUpClipz should listen to.',
    screenshotLabel: 'Microphone device picker',
    steps: [
      'For replay clipping, select your microphone by name under Replay audio source in Clips. For voice chat, select it in the Soundboard audio controls. Speak briefly and confirm the input meter moves.',
    ],
  },
  {
    slug: 'choosing-replay-audio-source',
    guideSlug: 'capture-trim-replay-first-clip',
    category: 'getting-started',
    title: 'Choosing replay audio source',
    summary: 'Decide what the rolling buffer records.',
    screenshotLabel: 'Replay audio source control on Clips',
    steps: [
      'In Clips, choose Microphone for your own voice or System audio for playback. The replay buffer records one source at a time.',
    ],
  },
  {
    slug: 'setting-the-clip-hotkey',
    guideSlug: 'capture-trim-replay-first-clip',
    category: 'getting-started',
    title: 'Setting the Clip hotkey',
    summary: 'Bind a global or in-app shortcut to capture the buffer.',
    screenshotLabel: 'Clip hotkey control',
    steps: [
      'On the Clips page, select the Clip hotkey control and press your preferred keys. Test the shortcut with the replay buffer listening.',
    ],
  },
  {
    slug: 'clip-button-does-nothing',
    guideSlug: 'fix-silent-clips-system-audio-and-hotkeys',
    category: 'clipping',
    title: 'Clip button does nothing',
    summary: 'Fix a Clip action that never creates a clip.',
    screenshotLabel: 'Recorder panel while listening',
    steps: [
      'Confirm the replay buffer is listening, wait a second for it to collect audio and try the on-screen Clip control.',
    ],
  },
  {
    slug: 'clip-has-no-audio',
    guideSlug: 'fix-silent-clips-system-audio-and-hotkeys',
    category: 'clipping',
    title: 'Clip has no audio',
    summary: 'Clips save but play back silent.',
    screenshotLabel: 'Silent waveform in trimmer',
    steps: [
      'Check which replay source is selected and record a fresh clip while that source is producing sound.',
    ],
  },
  {
    slug: 'could-not-decode-clip',
    guideSlug: 'fix-silent-clips-system-audio-and-hotkeys',
    category: 'clipping',
    title: 'Could not decode clip for editing',
    summary: 'The trimmer cannot open a captured or imported file.',
    screenshotLabel: 'Decode error state',
    steps: [
      'Try opening a fresh capture in the editor, or test with a known-good MP3 or WAV if you imported the file.',
    ],
  },
  {
    slug: 'wrong-microphone-selected',
    guideSlug: 'fix-silent-clips-system-audio-and-hotkeys',
    category: 'clipping',
    title: 'Wrong microphone selected',
    summary: 'Audio is coming from an unexpected device.',
    screenshotLabel: 'Device list with wrong mic highlighted',
    steps: [
      'For clipping, select your headset or desk microphone by name in SlipUpClipz and record a short test clip.',
    ],
  },
  {
    slug: 'system-audio-not-captured',
    guideSlug: 'fix-silent-clips-system-audio-and-hotkeys',
    category: 'clipping',
    title: 'System audio is not captured',
    summary: 'Game or Discord output never appears in clips.',
    screenshotLabel: 'Replay source set to system audio',
    steps: [
      'Select System audio if available, play something you can hear while the buffer listens, and save a test clip.',
    ],
  },
  {
    slug: 'soundboard-cannot-be-heard',
    category: 'soundboard',
    title: 'Soundboard cannot be heard',
    summary: 'Pads trigger but you or Discord hear nothing.',
    screenshotLabel: 'Audio output section',
    steps: [
      'Check the output device in Settings / Soundboard mixer.',
      'Raise pad volume and master output.',
      'If routing to Discord, select the virtual cable in both SlipUpClipz and Discord.',
      'Use Hear Myself to confirm local monitoring.',
    ],
  },
  {
    slug: 'hotkey-does-not-work',
    guideSlug: 'fix-silent-clips-system-audio-and-hotkeys',
    category: 'soundboard',
    title: 'Hotkey does not work',
    summary: 'Keyboard shortcuts do not fire pads or Clip.',
    screenshotLabel: 'Hotkey binding dialog',
    steps: [
      'Check the pad or Clip binding and enable global hotkeys in Settings if the shortcut needs to work while another app has focus.',
    ],
  },
  {
    slug: 'imported-mp3-wav-will-not-play',
    category: 'soundboard',
    title: 'Imported MP3 or WAV will not play',
    summary: 'Imports appear on pads but fail playback.',
    screenshotLabel: 'Import file dialog',
    steps: [
      'Re-import a known-good MP3 or WAV under a few megabytes.',
      'Avoid DRM-protected or unusual codecs.',
      'Check pad volume is not muted.',
      'Try Stop All Sounds, then trigger the pad again.',
    ],
  },
  {
    slug: 'stop-all-sounds',
    category: 'soundboard',
    title: 'Stop All Sounds',
    summary: 'Immediately silence every playing pad.',
    screenshotLabel: 'Stop All control',
    steps: [
      'Click Stop All Sounds on the Soundboard page, or use the Stop All hotkey if assigned.',
      'Confirm playing indicators clear on each pad.',
      'Trigger a single pad again to verify playback still works.',
    ],
  },
  {
    slug: 'adjusting-pad-volume',
    category: 'soundboard',
    title: 'Adjusting pad volume',
    summary: 'Balance loud clips without changing your mic.',
    screenshotLabel: 'Per-pad volume slider',
    steps: [
      'Open the pad controls for the sound you want to change.',
      'Move the per-pad volume slider.',
      'Preview the pad and adjust until it sits under your voice.',
    ],
  },
  {
    slug: 'installing-vb-audio-virtual-cable',
    guideSlug: 'route-discord-audio-and-fix-echo',
    category: 'discord',
    title: 'Installing VB-Audio Virtual Cable',
    summary: 'Add a virtual device for Discord and game voice routing.',
    screenshotLabel: 'VB-Audio Cable download page',
    steps: [
      'Install VB-Audio Virtual Cable from the official VB-Audio site, then confirm CABLE Input and CABLE Output appear in Windows sound devices.',
    ],
  },
  {
    slug: 'selecting-virtual-device-in-slipupclipz',
    guideSlug: 'route-discord-audio-and-fix-echo',
    category: 'discord',
    title: 'Selecting the virtual device in SlipUpClipz',
    summary: 'Send mic + soundboard into the cable.',
    screenshotLabel: 'Virtual output device picker',
    steps: [
      'In the SlipUpClipz Live Audio Mixer, choose VB-Cable (CABLE Input) as the routed output for the mic and pads.',
    ],
  },
  {
    slug: 'selecting-virtual-microphone-in-discord',
    guideSlug: 'route-discord-audio-and-fix-echo',
    category: 'discord',
    title: 'Selecting the virtual microphone in Discord',
    summary: 'Point Discord at the cable so friends hear your mix.',
    screenshotLabel: 'Discord voice settings input device',
    steps: [
      'In Discord, open User Settings → Voice & Video and set Input Device to CABLE Output (VB-Audio Virtual Cable).',
    ],
  },
  {
    slug: 'mixing-live-mic-and-soundboard',
    guideSlug: 'route-discord-audio-and-fix-echo',
    category: 'discord',
    title: 'Mixing live microphone and soundboard',
    summary: 'Keep talking while pads play into the same virtual mic.',
    screenshotLabel: 'Mixer controls',
    steps: [
      'Select your microphone in the Live Audio Mixer, then send the mix to CABLE Input so Discord can receive both your voice and the pads.',
    ],
  },
  {
    slug: 'using-hear-myself',
    guideSlug: 'route-discord-audio-and-fix-echo',
    category: 'discord',
    title: 'Using Hear Myself',
    summary: 'Monitor your processed voice in headphones.',
    screenshotLabel: 'Hear Myself toggle',
    steps: [
      'Enable Hear Myself on the Soundboard to hear your microphone in your headphones and adjust the monitoring level.',
    ],
  },
  {
    slug: 'troubleshooting-echo-or-doubled-audio',
    guideSlug: 'route-discord-audio-and-fix-echo',
    category: 'discord',
    title: 'Troubleshooting echo or doubled audio',
    summary: 'Stop hearing yourself twice in Discord or locally.',
    screenshotLabel: 'Discord echo cancellation settings',
    steps: [
      'Use headphones and check Hear Myself, Discord mic monitoring, and Listen to this device in Windows for extra monitoring paths.',
    ],
  },
  {
    slug: 'enabling-voice-effects',
    category: 'voice-effects',
    title: 'Enabling effects',
    summary: 'Turn on real-time voice processing.',
    screenshotLabel: 'Voice effects enable toggle',
    steps: [
      'Open Voice Effects on the Soundboard page.',
      'Enable effects.',
      'Speak while monitoring to confirm the change.',
    ],
  },
  {
    slug: 'adjusting-pitch-and-bass',
    category: 'voice-effects',
    title: 'Adjusting pitch and bass',
    summary: 'Fine-tune how processed your voice sounds.',
    screenshotLabel: 'Pitch and bass sliders',
    steps: [
      'Move pitch up or down in small steps.',
      'Adjust bass for warmth or thinness.',
      'Use Hear Myself to evaluate before joining a call.',
    ],
  },
  {
    slug: 'using-voice-presets',
    category: 'voice-effects',
    title: 'Using presets',
    summary: 'Apply Deep, Squeaky, Radio, or Robot quickly.',
    screenshotLabel: 'Preset buttons',
    steps: [
      'Choose a preset such as Deep, Squeaky, Radio, or Robot.',
      'Preview with Hear Myself.',
      'Switch back to Normal when you want your regular voice.',
    ],
  },
  {
    slug: 'reducing-delay-or-distortion',
    category: 'voice-effects',
    title: 'Reducing delay or distortion',
    summary: 'Keep effects usable in live chat.',
    screenshotLabel: 'Effects panel with moderate settings',
    steps: [
      'Avoid extreme pitch values during competitive play.',
      'Close unused audio apps competing for the device.',
      'Disable effects temporarily to compare latency.',
      'Update your audio drivers if distortion persists.',
    ],
  },
  {
    slug: 'checking-for-updates',
    category: 'updates',
    title: 'Checking for updates',
    summary: 'See if a newer SlipUpClipz build is available.',
    screenshotLabel: 'Settings Updates section',
    steps: [
      'Open Settings → Updates.',
      'Click Check for Updates.',
      'If an update exists, wait for the download to finish.',
    ],
  },
  {
    slug: 'restarting-to-install',
    category: 'updates',
    title: 'Restarting to install',
    summary: 'Apply a downloaded update safely.',
    screenshotLabel: 'Update ready dialog',
    steps: [
      'When prompted that an update is ready, choose Restart Now.',
      'Or choose Later and use Restart and Install in Settings when you are not mid-game.',
      'After relaunch, confirm the version number in Settings.',
    ],
  },
  {
    slug: 'activating-pro',
    category: 'updates',
    title: 'Activating Pro',
    summary: 'Unlock Pro features with your license key.',
    screenshotLabel: 'License activation panel',
    steps: [
      'Open Settings and find the License section.',
      'Paste your Pro license key.',
      'Activate and confirm Pro unlocks 50 soundboard pads and Pro Cut. AI Voice Clip Cloning is included with Pro on the v0.1.6 Windows installer. The current Microsoft Store release does not include it.',
      'Global hotkeys, VB-Cable routing, voice effects, Hear Myself, and Start with Windows are already included on the Free plan.',
    ],
  },
  {
    slug: 'canceling-pro',
    category: 'updates',
    title: 'Canceling Pro renewal',
    summary: 'Stop the next annual charge without removing the license from this PC.',
    screenshotLabel: 'License section',
    omitScreenshot: true,
    steps: [
      'On the website, open Pricing and find Manage subscription. You can do this without the app. In the app, open Settings → License and use Manage subscription.',
      'Enter the Pro license key from the purchase email and the email address you used at Stripe Checkout. If you lost the key, enter only the purchase email and choose Email me a cancellation link. That link expires in 60 minutes.',
      'Stripe opens a billing page. Choose the option to cancel the subscription or turn off automatic renewal.',
      'Pro stays available until the end of the period you already paid. Stripe shows that date. A full refund of that current year ends Pro immediately and cancels future charges. A partial refund does not.',
      'Remove license from this device frees Pro for one other computer. It does not cancel billing, delete clips, or change the paid period. If the old computer is gone, enter the key on the new one and transfer it with the purchase email.',
    ],
    tips: [
      'Microsoft Store purchases are canceled through Microsoft, not through this Stripe page.',
    ],
  },
  {
    slug: 'moving-to-another-computer',
    category: 'updates',
    title: 'Moving to another computer',
    summary: 'Install SlipUpClipz elsewhere and restore Pro.',
    screenshotLabel: 'Fresh install license screen',
    steps: [
      'Install SlipUpClipz on the new PC from the official download.',
      'Sign in / activate with the same Pro key when prompted.',
      'Reconfigure devices and hotkeys on the new machine.',
      'Contact support if activation fails after a hardware move.',
    ],
  },
  {
    slug: 'restoring-access',
    category: 'updates',
    title: 'Restoring access',
    summary: 'Recover Pro when a key or purchase receipt is missing.',
    screenshotLabel: 'Contact support form',
    steps: [
      'Search your email for the original purchase or license message.',
      'Try activating again from Settings → License.',
      'Contact Support with your purchase email and approximate order date.',
    ],
  },
]

export function getArticleBySlug(slug: string): HelpArticle | undefined {
  return HELP_ARTICLES.find((article) => article.slug === slug)
}

export function getArticlesByCategory(category: HelpCategoryId): HelpArticle[] {
  return HELP_ARTICLES.filter((article) => article.category === category)
}
