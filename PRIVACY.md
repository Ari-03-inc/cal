# Cal privacy policy

Last updated December 30, 2026.

Cal is a calendar, task manager and habit tracker for Mac, iPhone and iPad. This policy explains what Cal stores and where it goes.

## On your device

Cal keeps your tasks, time blocks, habits and settings in a database on the device. If you don't sign in, that data stays on the device unless you use the optional AI in Cal (see [Optional AI](#optional-ai)) or choose a cloud service for meeting transcripts (see [Meeting recordings and notes](#meeting-recordings-and-notes)).

Calendar events come from the calendars already set up on your device, read and edited through Apple's calendar access. Cal never uploads your calendar events, except for the details you choose to include in AI requests (see [Optional AI](#optional-ai)). AI assistants you connect on your Mac can read them too (see [AI assistants on your Mac](#ai-assistants-on-your-mac-local-mcp)). If you turn on "Share when you're busy", which is off by default, Cal uploads the times you're busy, and nothing else about your events (see [AI assistants elsewhere](#ai-assistants-elsewhere-remote-mcp)). If you choose to write time blocks to one of your calendars, they go to that calendar like any other event.

## When you sign in

Signing in with Google is optional. It turns on sync between your devices. When you sign in:

- Google shares your name, email address and profile picture with Cal, which uses them to identify your account.
- Cal stores your tasks, time blocks, habits and settings on [Convex](https://www.convex.dev), its hosted database, so your other devices can sync them.

Calendar events still stay on each device. Only the times you're busy are uploaded, and only if you turn that on (see [AI assistants elsewhere](#ai-assistants-elsewhere-remote-mcp)).

## Optional AI

AI in Cal is off until you connect an account in Settings > AI. Connecting your first account turns it on, and Cal says so before and after. You can turn it off anytime in Settings > AI, and connecting another account later doesn't turn it back on. If you remove all your accounts, AI is off again, and the next account you connect counts as your first: connecting it turns AI on, even if you had turned it off before. Without AI, Quick Entry works entirely on your device: it reads what you type there and sends it nowhere. With it on, that is still what Enter and Add do. Only "Ask AI" sends what you type to a provider. Meeting notes use the same accounts and are described in [Meeting recordings and notes](#meeting-recordings-and-notes).

You use your own account with an AI provider, in one of these ways:

- Your own API key for OpenAI, Anthropic, Google Gemini or xAI.
- Your ChatGPT plan, through "Sign in with ChatGPT", on the Mac only.
- Your Claude plan, through the Claude Code already installed and signed in on your Mac, only in builds of Cal that turn this on.

Your device sends each Ask AI request directly to the provider you chose, never through Cal's servers. With a Claude plan, Cal hands the request to Claude Code on your Mac, which sends it to Anthropic. Claude Code keeps its own sign-in: Cal asks it who is signed in, and never reads or stores its credentials. A request contains what you typed, the current time and your time zone, and the names of your projects and habits with the IDs Cal uses for them internally, so the AI can say which one you meant. The provider handles it under its own terms and privacy policy.

Event names, event notes and the times you're busy are not included by default. Each has its own switch in Settings > AI, under "What AI can see", and is sent only while that switch is on. The times you're busy are also left out of requests that don't seem to ask about your time, such as "Buy milk". Events in calendars you have hidden in Cal are never sent.

Separately from Ask AI, Cal refreshes the list of available models from each provider you connected. While AI is on, it does this on its own when a list is out of date, for example when you open the app or its AI settings, and also when you connect an account or refresh a list yourself, even with AI off. These requests use your key or sign-in to fetch details about models, such as their names. They contain nothing you typed and no calendar data, tasks or habits.

Your keys and sign-ins are encrypted on the device: on the Mac with a key kept in the macOS Keychain, and on iPhone and iPad in the iOS Keychain. They stay on that device, and Cal never syncs them to Convex or to your other devices. The same goes for your AI settings.

You can disconnect an account or use "Remove all accounts" in Settings > AI, under Advanced, at any time. For ChatGPT, Cal also asks OpenAI to end the sign-in, and tells you if it couldn't confirm that. You can also remove Cal's access to your ChatGPT account in ChatGPT's own settings.

## AI assistants on your Mac (Local MCP)

Off until you turn on "Let apps on this Mac use Cal" in Settings > Connected apps on the Mac. It lets AI assistants on that Mac that you connect to Cal, such as Claude Desktop or Claude Code, read your schedule, calendar events, tasks and habits, and change your tasks, time blocks and habits. Events in calendars you have hidden in Cal are left out.

While it is on, any program running under your macOS user account can read the local token Cal keeps for it and connect. There is no list of assistants to approve one by one, so turn it on only if you trust the programs you run.

Local MCP works independently of Settings > AI. It works even if AI in Cal is off, and the switches there for including event names and notes in AI requests don't apply to it.

Ordinary task and habit edits happen immediately. Larger schedules are shown as a preview first, and are applied once you agree.

Three more switches, each off by default, let assistants edit your calendar events, read the summaries of your recorded meetings, and read their transcripts.

Cal gives this data only to programs running as you on your Mac, and never sends it through its own servers. But an assistant usually sends what it reads to its own AI provider, under that provider's terms and privacy policy. Turning it off disconnects every assistant at once. What they have already read stays with them.

## AI assistants elsewhere (Remote MCP)

Remote MCP lets AI assistants that don't run on your Mac, such as Claude.ai and ChatGPT, use your Cal account. Claude Code can connect this way too. None can until you connect it yourself: you sign in to Cal in your browser, see which service is asking and what it will be able to do, and allow it. The connection uses OAuth 2.1, so the assistant never gets your Google password.

A connected assistant works with what Cal has synced to Convex, within what you allowed: your tasks, projects and areas, time blocks and habits, which it can also change, and the meeting summaries you chose to sync, which it can only read. It never gets recordings, transcripts or the events in your device's calendars. Changes it suggests are kept on Convex for a limited time so you can approve them. What an assistant reads goes to its provider, under that provider's terms and privacy policy.

**Busy times.** Off by default, for each account on each Mac: turning it on for one account doesn't turn it on for another you sign in to. If you turn on "Share when you're busy" in Settings > Connected apps on the Mac, Cal uploads when you're busy to Convex, so that connected assistants can plan around it. It uploads only start and end times, for the past 24 hours and next 30 days, along with a random ID for that Mac and the time of the upload. They come from events marked busy in the calendars you have showing. All-day, declined and free events are left out, and so are hidden calendars and those you treat as free. Titles, notes, places, attendees, links and calendar names are never uploaded.

Turning the switch off, or using "Clear now" under Details, stops the uploads for the account signed in and deletes its uploaded times at once, including those from your other Macs. "Clear now" works whether or not that Mac shares. Another Mac where the switch is still on uploads its own again. If you are offline, the times are deleted once you're back online. If you switch accounts or sign out before that, they are deleted once you sign in to that account again on that Mac. Signing out alone doesn't delete them, but Cal's server deletes times that are over within about a day, and all times from a Mac that hasn't updated them for 7 days.

**Disconnecting.** Settings > Connected apps on the Mac lists the assistants connected to your account. Disconnecting one ends its ability to renew its access at once. Access it was already given runs out by itself within 15 minutes. What it has already read stays with it.

## Meeting recordings and notes

On the Mac, Cal can record a meeting when you start a recording. It records your microphone and, if you choose it, the sound of one app or of the whole Mac. Recordings, transcripts and notes are kept on that Mac. Tell the people you record, and follow the law where you are.

**Transcripts.** By default, speech is turned into text on your Mac, and no audio leaves it. You can instead choose a cloud model from OpenAI, Deepgram, xAI, Groq, ElevenLabs or AssemblyAI, with your own API key. Your Mac then sends the audio of the meetings you record directly to that service, never through Cal's servers, and what it keeps is under its own terms and privacy policy. Keys you add in Settings > Meetings are kept on that Mac, encrypted, sent only to the service they are for, and removed there: turning off AI or removing its accounts leaves them. If you download a model that runs on your Mac, it comes from Hugging Face, which sees your IP address as any website does, and nothing of yours is sent with it. Cal asks before it uploads a recording you made for a model on your Mac. If you add your own transcription program, Cal passes it the audio and can't control what it does with it.

**Audio.** Cal deletes a recording's audio once its transcript is saved, unless you turn that off in Settings > Meetings. If transcription fails, the audio is kept for up to 24 hours so you can try again, then deleted. With that setting off, the audio stays on that Mac until you delete the meeting.

**AI notes.** Cal makes notes from a transcript when you ask it to, or after every transcription if you turn on "Auto-summarize after transcription", which is off by default. Your Mac sends the transcript, the meeting's title, date and time zone, your own notes for that meeting, including any you wrote before it, and the template directly to the AI provider you chose. The provider and model are settled when the notes are asked for or queued. Changing your default later doesn't send that transcript to anyone else, and if the model is no longer available, Cal asks you to choose again. Long meetings take several requests. The audio is not sent. Action items and follow-up meetings are only suggestions until you add them.

**Summaries on iPhone and iPad.** Off by default. If you turn on "Sync approved summaries to iPhone & iPad", each meeting gets a button that shows its summary and, once you approve it, sends it to your other devices through Convex. Nothing is sent before that, and what you see is exactly the text that is sent. A synced summary has at most 32 KiB of text, including any names in it, along with the meeting's title, time and template name and the calendar's ID for the event. The audio, the transcript itself, your own notes, action items, follow-up meetings and attendee lists are not synced. But an AI model writes the summary from the transcript and your notes, so it can repeat names, quotes and other details from them: read it before you approve it. Cal takes out web addresses and links to calls before it syncs a summary, and its server refuses a summary that has any.

You can remove one summary, or all of them, at any time. A summary that hasn't been sent yet is dropped without sending its text. One that has been sent is deleted from Convex and your other devices. If you are offline, that happens once you're back online. If you sent it from an account you have since switched from or signed out of, it happens once you sign in to that account again on that Mac. Until then, that account's copy stays on Convex and its other devices.

You can delete a meeting in Meeting Notes. Its audio, transcript and notes are deleted from your Mac, and its synced summaries are removed in the same way.

## What Cal doesn't do

Cal has no ads, analytics or tracking, and it doesn't sell or share your data with anyone except the services above: those Cal needs for sync, and the AI and transcription services and assistants you choose to use.

## Beta testing

If you test Cal through TestFlight, Apple may share crash reports, the feedback you send, and basic device information with the developer, as described in [Apple's TestFlight terms](https://www.apple.com/legal/internet-services/itunes/testflight/).

## Deleting your data

On iPhone and iPad, deleting the app removes its data from that device, except that iOS can keep Keychain items, such as API keys, after an app is deleted. If you connected an AI account, use "Remove all accounts" in Settings > AI, under Advanced, before you delete the app.

On the Mac, quit Cal and delete `~/Library/Application Support/Cal` as well as the app. That folder also holds your meeting recordings, transcripts and notes.

To delete your synced account data, open an issue at [github.com/Ari-03-inc/cal](https://github.com/Ari-03-inc/cal/issues) and it will be removed.

## Changes

Updates to this policy will appear on this page with a new date.
