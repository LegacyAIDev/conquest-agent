"""Conquest LiveAvatar backend -- local dev only.

Mirrors the Vercel Edge functions in api/*.js. Use this OR `vercel dev`.

  POST /api/create-session  -> mints LiveAvatar token + starts Voiceflow v4 session
  POST /api/chat            -> SSE stream of sentence-level chunks from
                               Voiceflow's /v4/interact/stream (completion events)
  GET  /                    -> serves index.html

True token-level streaming: Voiceflow's v4 endpoint emits `completion` traces
(state: start/content/end). We accumulate `content` chunks and emit them
sentence-by-sentence so the avatar starts speaking sentence 1 while the LLM
is still generating sentence 2.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import uuid
from pathlib import Path

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse

load_dotenv()

LIVEAVATAR_API_KEY = os.environ.get("LIVEAVATAR_API_KEY")
AVATAR_ID = os.environ.get("AVATAR_ID")
VOICE_ID = os.environ.get("VOICE_ID") or None
IS_SANDBOX = (os.environ.get("IS_SANDBOX", "true").lower() == "true")

VOICEFLOW_API_KEY = os.environ.get("VOICEFLOW_API_KEY")
VOICEFLOW_PROJECT_ID = os.environ.get("VOICEFLOW_PROJECT_ID")
VOICEFLOW_VERSION_ID = os.environ.get("VOICEFLOW_VERSION_ID")  # used as environmentID

_missing = [
    name for name, val in [
        ("LIVEAVATAR_API_KEY", LIVEAVATAR_API_KEY),
        ("AVATAR_ID", AVATAR_ID),
        ("VOICEFLOW_API_KEY", VOICEFLOW_API_KEY),
        ("VOICEFLOW_PROJECT_ID", VOICEFLOW_PROJECT_ID),
        ("VOICEFLOW_VERSION_ID", VOICEFLOW_VERSION_ID),
    ] if not val
]
if _missing:
    raise RuntimeError(
        f"Missing required env vars: {', '.join(_missing)}. See .env.example."
    )

LIVEAVATAR_BASE = "https://api.liveavatar.com"
VOICEFLOW_BASE = "https://general-runtime.voiceflow.com"
HERE = Path(__file__).parent

# Sentence-boundary detector for completion content accumulation.
SENTENCE_RX = re.compile(r"^([\s\S]*?[.!?][\"')\]]*)(\s+|$)")

app = FastAPI(title="Conquest Avatar (local dev)")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
async def root():
    return FileResponse(HERE / "index.html")


@app.post("/api/create-session")
async def create_session():
    voiceflow_user_id = f"conquest-{uuid.uuid4()}"

    async with httpx.AsyncClient(timeout=20) as client:
        la_task = _mint_liveavatar(client)
        vf_task = _start_voiceflow_session(client, voiceflow_user_id)
        la, vf = await asyncio.gather(la_task, vf_task, return_exceptions=False)

    return {
        **la,
        "voiceflow_user_id": voiceflow_user_id,
        "voiceflow_session_key": vf["session_key"],
    }


async def _mint_liveavatar(client: httpx.AsyncClient) -> dict:
    body: dict = {
        "mode": "FULL",
        "avatar_id": AVATAR_ID,
        "avatar_persona": {"language": "en"},
    }
    if VOICE_ID:
        body["avatar_persona"]["voice_id"] = VOICE_ID
    if IS_SANDBOX:
        body["is_sandbox"] = True

    r = await client.post(
        f"{LIVEAVATAR_BASE}/v1/sessions/token",
        headers={"X-API-KEY": LIVEAVATAR_API_KEY, "Content-Type": "application/json"},
        json=body,
    )
    if r.status_code >= 400:
        raise HTTPException(r.status_code, f"LiveAvatar token error: {r.text}")
    payload = r.json()
    data = payload.get("data") or payload
    token = data.get("session_token") or data.get("token")
    if not token:
        raise HTTPException(500, f"Unexpected LiveAvatar response: {payload}")
    return {"session_token": token, "session_id": data.get("session_id")}


async def _start_voiceflow_session(
    client: httpx.AsyncClient, user_id: str
) -> dict:
    url = (
        f"{VOICEFLOW_BASE}/v4/project/{VOICEFLOW_PROJECT_ID}"
        f"/environment/{VOICEFLOW_VERSION_ID}/session"
    )
    r = await client.post(
        url,
        headers={
            "Authorization": VOICEFLOW_API_KEY,
            "Content-Type": "application/json",
        },
        json={"userID": user_id},
    )
    if r.status_code >= 400:
        raise HTTPException(r.status_code, f"Voiceflow session start error: {r.text}")
    body = r.json()
    key = body.get("sessionKey")
    if not key:
        raise HTTPException(500, f"Unexpected Voiceflow session response: {body}")
    return {"session_key": key}


@app.post("/api/chat")
async def chat(request: Request):
    body = await request.json()
    session_key: str = (body.get("voiceflow_session_key") or "").strip()
    user_text: str = (body.get("text") or "").strip()
    if not session_key:
        raise HTTPException(400, "voiceflow_session_key required")

    action = (
        {"type": "text", "payload": user_text}
        if user_text else {"type": "launch"}
    )

    async def event_stream():
        pending = ""

        def flush_sentences():
            nonlocal pending
            out: list[str] = []
            while True:
                m = SENTENCE_RX.match(pending)
                if not m:
                    break
                sentence = m.group(1).strip()
                pending = pending[len(m.group(0)):]
                if sentence:
                    out.append(sentence)
            return out

        async with httpx.AsyncClient(timeout=60) as client:
            try:
                async with client.stream(
                    "POST",
                    f"{VOICEFLOW_BASE}/v4/interact/stream",
                    headers={
                        "Authorization": session_key,
                        "Content-Type": "application/json",
                        "Accept": "text/event-stream",
                    },
                    json={"action": action, "config": {"completionEvents": True}},
                ) as r:
                    if r.status_code >= 400:
                        err = (await r.aread()).decode(errors="replace")
                        yield _sse({"error": f"voiceflow {r.status_code}: {err}"})
                        yield b"data: [DONE]\n\n"
                        return

                    buf = ""
                    async for chunk in r.aiter_text():
                        buf += chunk
                        while "\n\n" in buf:
                            ev_block, buf = buf.split("\n\n", 1)
                            data_line = next(
                                (l for l in ev_block.split("\n") if l.startswith("data: ")),
                                None,
                            )
                            if not data_line:
                                continue
                            try:
                                trace = json.loads(data_line[6:])
                            except json.JSONDecodeError:
                                continue

                            t = trace.get("type")
                            if t == "completion":
                                state = (trace.get("payload") or {}).get("state")
                                if state == "content":
                                    pending += (trace.get("payload") or {}).get("content", "")
                                    for s in flush_sentences():
                                        yield _sse({"text": s})
                                elif state == "end":
                                    if pending.strip():
                                        yield _sse({"text": pending.strip()})
                                    pending = ""
                            elif t in ("text", "speak"):
                                msg = (trace.get("payload") or {}).get("message", "").strip()
                                if msg:
                                    yield _sse({"text": msg})
                    if pending.strip():
                        yield _sse({"text": pending.strip()})
            except Exception as e:
                yield _sse({"error": str(e)})
            finally:
                yield b"data: [DONE]\n\n"

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        },
    )


def _sse(obj: dict) -> bytes:
    return f"data: {json.dumps(obj)}\n\n".encode()


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8000, log_level="info")
