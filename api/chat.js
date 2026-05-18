// Vercel Edge Function: POST /api/chat
//
// REAL token-level streaming via Voiceflow's v4 SSE endpoint.
//
// Pipeline:
//   browser
//     -> POST /api/chat { voiceflow_session_key, text }
//     -> we POST /v4/interact/stream with completionEvents=true
//     -> Voiceflow sends `completion` traces: state="start" | "content" | "end"
//     -> we accumulate `content` chunks and emit on sentence boundaries
//     -> browser receives SSE `data: {"text": "..."}` per sentence
//     -> browser calls session.repeat(sentence) -> avatar speaks
//
// Why sentence-level chunks and not raw tokens?
// session.repeat() per token would make the avatar speak word-by-word with
// pauses. HeyGen's TTS wants sentence-ish input. We accumulate completion
// content until ". ", "! ", or "? " then flush.
//
// Env vars (set in Vercel):
//   VOICEFLOW_API_KEY  -- not strictly needed here (sessionKey carries auth)
//                         but kept for parity in case we need to retry session

export const config = {
  runtime: "edge",
  regions: ["syd1"],
};

const VF_BASE = "https://general-runtime.voiceflow.com";

export default async function handler(req) {
  if (req.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
  if (req.method !== "POST") return cors(new Response("method not allowed", { status: 405 }));

  let body;
  try { body = await req.json(); } catch { return cors(json({ error: "bad JSON" }, 400)); }

  const sessionKey = (body.voiceflow_session_key || "").trim();
  const text = (body.text || "").trim();
  if (!sessionKey) return cors(json({ error: "voiceflow_session_key required" }, 400));

  const action = text
    ? { type: "text", payload: text }
    : { type: "launch" };

  let vfResp;
  try {
    vfResp = await fetch(`${VF_BASE}/v4/interact/stream`, {
      method: "POST",
      headers: {
        Authorization: sessionKey,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        action,
        config: { completionEvents: true },
      }),
    });
  } catch (e) {
    return cors(json({ error: `voiceflow fetch failed: ${e}` }, 502));
  }

  if (!vfResp.ok || !vfResp.body) {
    const errText = await vfResp.text().catch(() => "");
    return cors(json({ error: `voiceflow ${vfResp.status}: ${errText}` }, vfResp.status));
  }

  // Forward sentence-level chunks as our own SSE.
  const stream = new ReadableStream({
    async start(controller) {
      const reader = vfResp.body.getReader();
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();

      const emit = (textChunk) => {
        const cleaned = textChunk.trim();
        if (cleaned) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: cleaned })}\n\n`));
        }
      };

      // State for accumulating completion-stream content into sentences.
      let pending = "";

      const tryFlushSentences = () => {
        // Pull off any complete sentences (ending in . ! ? optionally followed
        // by quote/paren) from the head of `pending`.
        const SENT = /^([\s\S]*?[.!?]["')\]]*)(\s+|$)/;
        let m;
        while ((m = pending.match(SENT))) {
          const sentence = m[1].trim();
          pending = pending.slice(m[0].length);
          if (sentence) emit(sentence);
        }
      };

      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });

          let sep;
          while ((sep = buf.indexOf("\n\n")) >= 0) {
            const evBlock = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            const dataLine = evBlock.split("\n").find((l) => l.startsWith("data: "));
            if (!dataLine) continue;
            let trace;
            try { trace = JSON.parse(dataLine.slice(6)); } catch { continue; }

            if (trace.type === "completion") {
              const state = trace.payload?.state;
              if (state === "start") {
                // New LLM generation -- nothing to do, just keep accumulating.
              } else if (state === "content") {
                pending += trace.payload?.content || "";
                tryFlushSentences();
              } else if (state === "end") {
                // Flush whatever's left (no trailing punctuation case).
                if (pending.trim()) emit(pending);
                pending = "";
              }
            } else if (trace.type === "text" || trace.type === "speak") {
              // Non-AI literal text blocks: emit directly.
              const msg = (trace.payload?.message || "").trim();
              if (msg) emit(msg);
            }
          }
        }
        // Stream ended without a final completion-end: flush whatever's left.
        if (pending.trim()) emit(pending);
      } catch (e) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ error: String(e) })}\n\n`),
        );
      } finally {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function cors(resp) {
  resp.headers.set("Access-Control-Allow-Origin", "*");
  resp.headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  resp.headers.set("Access-Control-Allow-Headers", "Content-Type");
  return resp;
}
