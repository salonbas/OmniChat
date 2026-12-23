# OmniChat Coach

Practice spoken English with a voice partner that runs on your own computer. Talk about something once, fix a few things, tell it again, and get notes. What you missed comes back in the next conversation.

Needs Node 22 or later and Chrome. There is nothing to install.

```bash
node coach/server.js
```

Open http://localhost:4173 and allow the microphone. Headphones help: the partner stops when it hears you.

This version is a **demo**. Robin reads a fixed script and your words are not recognized, so you can see the whole flow without an API key.

## How a conversation goes

1. **Talk.** Robin asks, you do most of the talking. No corrections unless Robin cannot follow you, or you miss something from an earlier note.
2. **Fix and retell.** Up to three fixes. You try first, then you tell the whole thing again.
3. **Wrap up**, then your notes.

The reasons behind this order are in [research.md](../docs/speaking-coach/research.md) (Traditional Chinese).

## Your files

Everything stays in `~/.config/omnichat/coach`. Demo conversations go in the `demo` folder inside it.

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

The browser only allows the microphone on `localhost`. To use a coach that runs on another computer, forward the port: `ssh -L 4173:localhost:4173 your-computer`.

## Another voice service

A voice is one file in `public/voices/` that exports `connect(session, { onTranscript, onStatus, onClosed })` and returns `{ steer(phase), stop() }`. [mock.js](public/voices/mock.js) is the smallest example.

## Tests

```bash
cd coach && node --test
```
