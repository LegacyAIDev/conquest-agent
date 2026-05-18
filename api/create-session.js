// Vercel Edge Function: POST /api/create-session
//
// Two things happen here:
//   1. Mint a HeyGen LiveAvatar session token (FULL mode).
//   2. Start a Voiceflow v4 conversation session, getting back a `sessionKey`
//      that the browser will pass to /api/chat for streaming interact calls.
//
// Returning the Voiceflow sessionKey from create-session (instead of fetching
// it on every /chat call) saves a ~100ms round-trip per turn.
//
// Env vars (set in Vercel project settings):
//   LIVEAVATAR_API_KEY        (required)
//   AVATAR_ID                 (required)
//   VOICE_ID                  (optional, for image avatars)
//   IS_SANDBOX                (optional, "true"/"false", default "true")
//   VOICEFLOW_API_KEY         (required)
//   VOICEFLOW_PROJECT_ID      (required)
//   VOICEFLOW_VERSION_ID      (required, used as the environmentID)

export const config = {
  runtime: "edge",
  regions: ["syd1"],
};

export default async function handler(req) {
  if (req.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
  if (req.method !== "POST") return cors(new Response("method not allowed", { status: 405 }));

  const liveAvatarKey = process.env.LIVEAVATAR_API_KEY;
  const avatarId = process.env.AVATAR_ID;
  const voiceId = process.env.VOICE_ID || null;
  const isSandbox = (process.env.IS_SANDBOX || "true").toLowerCase() === "true";
  const vfKey = process.env.VOICEFLOW_API_KEY;
  const vfProject = process.env.VOICEFLOW_PROJECT_ID;
  const vfEnv = process.env.VOICEFLOW_VERSION_ID;

  if (!liveAvatarKey || !avatarId) {
    return cors(json({ error: "missing LIVEAVATAR_API_KEY or AVATAR_ID" }, 500));
  }
  if (!vfKey || !vfProject || !vfEnv) {
    return cors(json({
      error: "missing VOICEFLOW_API_KEY, VOICEFLOW_PROJECT_ID, or VOICEFLOW_VERSION_ID",
    }, 500));
  }

  const voiceflowUserId = `conquest-${crypto.randomUUID()}`;

  // Run both calls in parallel.
  const [liveAvatarResult, voiceflowResult] = await Promise.all([
    mintLiveAvatarSession({ liveAvatarKey, avatarId, voiceId, isSandbox }),
    startVoiceflowSession({ vfKey, vfProject, vfEnv, userId: voiceflowUserId }),
  ]);

  if (liveAvatarResult.error) return cors(json(liveAvatarResult, liveAvatarResult.status || 500));
  if (voiceflowResult.error) return cors(json(voiceflowResult, voiceflowResult.status || 500));

  return cors(json({
    session_token: liveAvatarResult.session_token,
    session_id: liveAvatarResult.session_id,
    voiceflow_user_id: voiceflowUserId,
    voiceflow_session_key: voiceflowResult.session_key,
  }));
}

async function mintLiveAvatarSession({ liveAvatarKey, avatarId, voiceId, isSandbox }) {
  const body = {
    mode: "FULL",
    avatar_id: avatarId,
    avatar_persona: { language: "en" },
  };
  if (voiceId) body.avatar_persona.voice_id = voiceId;
  if (isSandbox) body.is_sandbox = true;

  let r, payload;
  try {
    r = await fetch("https://api.liveavatar.com/v1/sessions/token", {
      method: "POST",
      headers: { "X-API-KEY": liveAvatarKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    payload = await r.json();
  } catch (e) {
    return { error: `liveavatar fetch failed: ${e}`, status: 502 };
  }
  if (!r.ok) return { error: `liveavatar ${r.status}: ${JSON.stringify(payload)}`, status: r.status };

  const inner = payload.data || payload;
  const token = inner.session_token || inner.token;
  if (!token) return { error: `unexpected token response: ${JSON.stringify(payload)}`, status: 500 };
  return { session_token: token, session_id: inner.session_id };
}

async function startVoiceflowSession({ vfKey, vfProject, vfEnv, userId }) {
  const url =
    `https://general-runtime.voiceflow.com/v4/project/${vfProject}` +
    `/environment/${vfEnv}/session`;
  let r, body;
  try {
    r = await fetch(url, {
      method: "POST",
      headers: { Authorization: vfKey, "Content-Type": "application/json" },
      body: JSON.stringify({ userID: userId }),
    });
    body = await r.json();
  } catch (e) {
    return { error: `voiceflow session start failed: ${e}`, status: 502 };
  }
  if (!r.ok || !body.sessionKey) {
    return { error: `voiceflow session start ${r.status}: ${JSON.stringify(body)}`, status: r.status || 500 };
  }
  return { session_key: body.sessionKey };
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
