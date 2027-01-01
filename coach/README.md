# OmniChat Coach

Practice spoken English with a voice partner that runs on your own computer. Talk about something once, fix a few things, tell it again, and get notes. What you missed comes back in the next conversation.

Needs Node 22 or later and Chrome. There is nothing to install.

```bash
node coach/server.js
```

Open http://localhost:4173 and allow the microphone. Headphones help: the partner stops when it hears you.

By default this starts in **demo** mode (even if `OPENAI_API_KEY` is set): Robin reads a fixed script and your words are not recognized. The old `--demo` flag has been removed; pass `--live` to use the paid voice and notes services.

## Talk for real

1. Create an [OpenAI API key](https://platform.openai.com/api-keys) with a spending limit. The voice is `gpt-live-1.2` ([OpenAI pricing](https://developers.openai.com/api/docs/pricing#live-session-duration), verified 2027-01-01: $0.05/min audio, $0.07/min with video, $0.02/min standby), so a 10-minute audio conversation is about $0.55 with the wrap-up.
2. Save it outside this repository, in `~/.config/omnichat/coach.env`:
   ```
   OPENAI_API_KEY=sk-...
   ```
   Then `chmod 600 ~/.config/omnichat/coach.env`. Setting the environment variable works too.
3. Install [Claude Code](https://code.claude.com/docs/en/setup) and sign in once by running `claude`. It writes your notes.
4. Start with `--live`: `node coach/server.js --live`

`OPENAI_BASE_URL` is read from the same two places when `--live` is enabled. When it is set, the coach sends your API key and starts the conversation there instead of at `https://api.openai.com/v1`, and shows the custom URL in the top banner. If you set it for another tool, start the coach with `env -u OPENAI_BASE_URL node coach/server.js --live`.

In `--live` mode only one conversation can run at a time. The server keeps its own connection to it, and ends it at OpenAI when you finish, close the page, or reach the time limit (the length you chose plus 30 seconds). A new conversation starts only after OpenAI confirms that the last one ended. If OpenAI does not confirm, the page says so, because it may still be billing: close every other coach tab and try again, and restart the coach if that does not help.

Stopping or restarting the server does not end a conversation in an open tab. It goes on until that tab's own timer finishes, so close the tab too.

If OpenAI takes more than 20 seconds to start a conversation, the coach gives up without learning its ID, so it cannot end that one. The page never joins it, but check your OpenAI usage if this happens often.

> The voice has been tested with the documented message format and a local stand-in, not with the real OpenAI service.

Your voice goes to OpenAI while you talk, and the transcript goes to Claude for the notes. The key stays in the local server and is never sent to the browser.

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
| `--live` | | Enable paid OpenAI voice and Claude notes (requires `OPENAI_API_KEY`; demo by default) |

The browser only allows the microphone on `localhost`. To use a coach that runs on another computer, forward the port: `ssh -L 4173:localhost:4173 your-computer`.

## Another voice service

A voice is one file in `public/voices/` that exports `connect(session, { onTranscript, onStatus, onClosed })` and returns `{ steer(phase), stop() }`. Call `onClosed(reason)` when the service ends the conversation: the page shows the reason above the notes. A voice that starts a paid session through `/connect` must also POST to `/api/sessions/ID/close` whenever it stops, including when it fails to start. [mock.js](public/voices/mock.js) is the smallest example, [openai-live.js](public/voices/openai-live.js) is a real one.

## Tests

```bash
cd coach && node --test
```
