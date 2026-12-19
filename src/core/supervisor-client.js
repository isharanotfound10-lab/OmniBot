export async function requestSupervisor(action, target) {
  const url = process.env.OMNIBOT_CONTROL_URL;
  const token = process.env.OMNIBOT_CONTROL_TOKEN;
  if (!url || !token) return { ok: false, message: "This command is available only when OmniBot is running under the multi-bot supervisor." };
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ action, target }),
      signal: AbortSignal.timeout(5000)
    });
    const result = await response.json();
    if (!response.ok) return { ok: false, message: result.message || "The supervisor rejected that request." };
    return result;
  } catch {
    return { ok: false, message: "Could not reach the local bot supervisor. Try again in a moment." };
  }
}
