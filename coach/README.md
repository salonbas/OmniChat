# OmniChat Coach

Practice spoken English with a voice partner that runs on your own computer. Talk about something once, fix a few things, tell it again, and get notes. What you missed comes back in the next conversation.

Needs Node 22 or later and Chrome. There are no packages to install.

```bash
node coach/server.js
```

Open http://localhost:4173 and allow the microphone.

## What you need

No API key. Chrome turns your speech into text and reads Robin's lines aloud. Claude decides what Robin says and writes your notes.

Install [Claude Code](https://code.claude.com/docs/en/setup) and sign in once by running `claude`. Every reply uses your Claude plan.

- **It takes turns.** Robin answers four to five seconds after you stop, so you have time to think. The microphone is off while Robin talks: press **Cut in** to interrupt.
- **Where your words go.** Chrome sends your voice to Google to recognize it, and Robin's lines to Google to read them. The transcript goes to Claude.

To look around without Claude, add `--demo`: Robin reads a fixed script and your words are not recognized.

## A faster voice (optional)

With an OpenAI key the voice is `gpt-live-1.2`. It listens while it talks, so you can interrupt by speaking. It costs $0.05 a minute, about $0.55 for a 10-minute conversation with the wrap-up.

1. Create an [OpenAI API key](https://platform.openai.com/api-keys).
2. Save it outside this repository, in `~/.config/omnichat/coach.env`:
   ```
   OPENAI_API_KEY=sk-...
   ```
   Then `chmod 600 ~/.config/omnichat/coach.env`. Setting the environment variable works too.
3. Start it the same way. The coach uses OpenAI whenever a key is set.

`OPENAI_BASE_URL` is read from the same two places. When it is set, the coach sends your API key and starts the conversation there instead of at `https://api.openai.com/v1`. If you set it for another tool, start the coach with `env -u OPENAI_BASE_URL node coach/server.js`.

> This voice has been tested with the documented message format and a local stand-in, not with the real OpenAI service.

Use headphones, because this voice stops when it hears you. Your voice goes to OpenAI instead of Google. The key stays in the local server and is never sent to the browser.

## How a conversation goes

1. **Talk.** Robin asks, you do most of the talking. No corrections unless Robin cannot follow you, or you miss something from an earlier note.
2. **Fix and retell.** Up to three fixes. You try first, then you tell the whole thing again.
3. **Wrap up**, then your notes.

The reasons behind this order are in [research.md](../docs/speaking-coach/research.md) (Traditional Chinese).

## Your files

Notes are saved in `~/.config/omnichat/coach`. Demo conversations go in the `demo` folder inside it.

| File | What it is |
|---|---|
| `notes/*.md` | One note per conversation: better ways to say things, phrases to keep, and the transcript |
| `recycle.json` | What to bring back and when. Said it on your own: 3, 7, 14, then 30 days later. Missed it: next time |

## Options

| Option | Default | |
|---|---|---|
| `--topics DIR` | | Use your own `.md` files as topics. The first heading is the title, the rest is reference material for Robin |
| `--dir DIR` | `~/.config/omnichat/coach` | Where notes are saved |
| `--port N` | `4173` | |
| `--explain-in LANGUAGE` | `Traditional Chinese` | The language of the explanations in your notes |
| `--demo` | | Use the demo voice |

The browser only allows the microphone on `localhost`. To use a coach that runs on another computer, forward the port: `ssh -L 4173:localhost:4173 your-computer`.

## Another voice service

A voice is one file in `public/voices/` that exports `connect(session, { onTranscript, onStatus, onClosed })` and returns `{ steer(phase), stop() }`. Call `onClosed(reason)` when the service ends the conversation: the page shows the reason above the notes. [mock.js](public/voices/mock.js) is the smallest example. [browser.js](public/voices/browser.js) and [openai-live.js](public/voices/openai-live.js) are real ones.

## Tests

```bash
cd coach && node --test
```
