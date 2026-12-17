import { setTimeout as delay } from "node:timers/promises";

export async function requestBooks(url, key, wait = delay) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10000), redirect: "error",
      headers: key ? { "X-Goog-Api-Key": key } : {}
    });
    if (response.ok) return response.json();
    const body = await response.json().catch(() => null);
    const error = body?.error;
    const reason = [error?.errors?.[0]?.reason, error?.details?.[0]?.metadata?.quota_limit,
      error?.message].filter(Boolean).join(" ").replace(/\s+/g, " ");
    const safe = (key ? reason.replaceAll(key, "[redacted]") : reason).slice(0, 400);
    const message = `HTTP ${response.status} ${safe}`.trim();
    if (response.status !== 429) throw Error(message);
    const retry = response.headers.get("retry-after");
    const seconds = retry && /^\d+$/.test(retry) ? Number(retry) :
      Math.ceil((Date.parse(retry) - Date.now()) / 1000);
    const daily = /daily|per[ _-]?day|\/d\b/i.test(reason);
    const temporary = retry || /per[ _-]?(minute|second)|rateLimitExceeded/i.test(reason);
    if (daily || !temporary || attempt >= 2 || seconds > 120) {
      const hint = !key ? "Set GOOGLE_BOOKS_API_KEY for a project with Books API enabled." :
        "Check the Books API quota for this key's project in Google Cloud.";
      throw Error(message + " — " + hint);
    }
    const pause = Math.max(1, Number.isFinite(seconds) ? seconds : 30 * (attempt + 1));
    console.error(`${message} — retrying in ${pause}s (${attempt + 1}/2)`);
    await wait(pause * 1000);
  }
}
