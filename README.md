# Conquest Avatar (FULL Mode)

A real-time HeyGen LiveAvatar in your browser, with Voiceflow as the brain.
No LiveKit Cloud account required.

```
[Browser]                        [Backend - this folder]                  [Cloud]
  mic ---HeyGen ASR---> HeyGen --+
                                 |   POST /chat
  USER_TRANSCRIPTION event ----->+--------------------------> Voiceflow /interact
                                 |                              (Conquest C1 flow)
  session.repeat(reply) <--------+
  ---> avatar speaks
```

The Python backend does only two things: mints a LiveAvatar session token,
and proxies user messages to Voiceflow's Dialog Manager API. Everything else
(microphone, video, lip-sync) is handled by HeyGen's SDK in the browser.

## Files

| File | What it does |
|------|--------------|
| `server.py`      | FastAPI backend. Two endpoints: `/create-session` and `/chat`. |
| `index.html`     | Browser frontend. Uses `@heygen/liveavatar-web-sdk` from esm.sh -- no build step. |
| `.env`           | Your secrets (gitignored). |
| `.env.example`   | Template. |
| `pyproject.toml` | Python deps: fastapi, uvicorn, httpx, python-dotenv. |

## Run it

```powershell
# 1. Install deps (uv is already on your system)
python -m uv venv
.\.venv\Scripts\Activate.ps1
python -m uv pip install -e .

# 2. Start the server
python server.py

# 3. Open in browser
#    -> http://127.0.0.1:8000
#    Click "Start session", grant microphone permission, talk.
```

If you don't have `uv`, plain `pip` works too:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install fastapi "uvicorn[standard]" httpx python-dotenv
python server.py
```

## How a turn flows

1. User clicks **Start session**. Browser calls `/create-session` -> backend
   mints a LiveAvatar token (FULL mode, no LLM configured, sandbox=true) +
   generates a fresh Voiceflow user ID.
2. SDK connects to LiveAvatar. Video streams to `<video id="avatar">`.
   Mic capture starts automatically (`voiceChat: true`).
3. User speaks. HeyGen's ASR fires `USER_TRANSCRIPTION` event with the text.
4. Browser calls `POST /chat { voiceflow_user_id, text }`.
5. Backend calls Voiceflow `/state/user/<id>/interact`, pulls the speak
   traces, returns concatenated text.
6. Browser calls `session.repeat(text)` -> avatar speaks the text verbatim.
   No HeyGen LLM is involved (we never configured one).

## Why no `context_id`?

In FULL Mode, supplying a `context_id` tells HeyGen's built-in LLM what to
say automatically. Since we want Voiceflow to be the brain, we omit it.
HeyGen then does ASR only and waits for our `repeat()` commands.

(The "no context = silent avatar" gotcha in the docs refers to auto-response.
Manual `repeat()` commands still work fine.)

## Sandbox vs production

`IS_SANDBOX=true` in `.env`. Sessions are short (~1 min) and cost no credits --
perfect for testing. Flip to `false` once you've validated the loop.

## Voiceflow stateful sessions

Each `/create-session` generates a new Voiceflow user ID (`conquest-<uuid>`).
Voiceflow tracks conversation state per user ID server-side, so we don't
have to replay history -- just send the latest user message each turn.

The Conquest C1 flow (production version) handles the actual dialogue.
Update `VOICEFLOW_VERSION_ID` to point at a different version (dev vs prod).

## Going to multi-user

The current `_launched: dict` in `server.py` is in-memory and process-local.
That's fine for single-user testing. For multi-user / production:

- Move `_launched` to Redis (or just call Voiceflow's launch action
  unconditionally and ignore the duplicate greeting).
- Front the backend with an auth layer so anonymous internet users can't
  mint LiveAvatar sessions on your dime.

## Deploying to Vercel

The repo is set up to deploy as a static site + two Python serverless
functions. The functions in `api/` use stdlib only (no FastAPI, no httpx)
so cold start stays under ~300ms.

```
api/
  create-session.py    -> POST /api/create-session
  chat.py              -> POST /api/chat
index.html             -> /
vercel.json            -> region pinned to syd1 (Sydney)
```

### One-time setup

```powershell
# 1. Install the Vercel CLI globally (uses Node, which you already have)
npm i -g vercel

# 2. From the project folder, log in and link
cd "C:\Users\asif computer\conquest-avatar-fullmode"
vercel login
vercel link     # creates a new project on first run
```

### Set environment variables in Vercel

`.env` is NOT uploaded -- secrets must be set in the Vercel dashboard or
via CLI. From the project folder:

```powershell
vercel env add LIVEAVATAR_API_KEY   production
vercel env add AVATAR_ID            production
vercel env add VOICE_ID             production   # optional, leave blank
vercel env add IS_SANDBOX           production   # "true" or "false"
vercel env add VOICEFLOW_API_KEY    production
vercel env add VOICEFLOW_PROJECT_ID production   # NOT versionID -- see below
```

**VOICEFLOW_PROJECT_ID vs VOICEFLOW_VERSION_ID** -- these are different.
The streaming endpoint needs the project ID, not the version ID. To find
yours:

```powershell
$key = "<your VOICEFLOW_API_KEY>"
$ver = "<your VOICEFLOW_VERSION_ID>"
curl -H "Authorization: $key" "https://api.voiceflow.com/v2/versions/$ver" |
  ConvertFrom-Json | Select-Object -ExpandProperty projectID
```

Each `vercel env add` prompts you to paste the value. Repeat with
`preview` and `development` if you want them available in those scopes too.

### Deploy

```powershell
vercel              # preview deploy -- gives you a unique URL
vercel --prod       # production deploy -- updates your stable URL
```

### Test locally with Vercel's runtime

```powershell
vercel dev          # mimics production routing on http://localhost:3000
```

`vercel dev` reads env vars from your linked project automatically, so it
runs against the same secrets as production. Use this instead of
`python server.py` once you're deployed -- it catches Vercel-specific
issues (cold starts, region routing) that the FastAPI dev server hides.

### Why region `syd1`?

Conquest is Australia-based. Vercel functions in `syd1` shave 200-300ms
off every Voiceflow round-trip compared to `us-east1` (the default).
For other clients, swap the region in `vercel.json`:

| Region | Code |
|--------|------|
| Sydney | `syd1` |
| Singapore | `sin1` |
| London | `lhr1` |
| Frankfurt | `fra1` |
| US East | `iad1` |
| US West | `sfo1` |

### Securing the deployed endpoint

A public Vercel URL means anyone who finds it can mint LiveAvatar sessions
on your dime. Before sharing the link:

- Add Vercel's "Password Protection" (paid plan) or "Vercel Authentication"
  to gate the whole site.
- Or add a simple header check in `api/create-session.py`: require
  `X-Conquest-Token` matching an env-var secret.
- Or move auth to a CloudFlare Worker / Edge Middleware in front.
