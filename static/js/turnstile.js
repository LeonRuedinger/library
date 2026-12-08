// Cloudflare Turnstile (bot protection). Disabled on localhost:8000 for testing.
let turnstileToken = "";
let turnstileWidgetId;
const turnstileStatus = document.getElementById("turnstile-status");

function showTurnstileError(code) {
  turnstileToken = "";
  turnstileStatus.textContent = uiText(String(code) === "110200"
    ? "Security verification is not configured for this website address."
    : "Security verification could not load. Reload the page and try again.");
  turnstileStatus.hidden = false;
}

const isLocalTest =
  window.location.hostname === "localhost" &&
  window.location.port === "8000";

window.onTurnstileLoaded = function () {
  if (isLocalTest || typeof turnstile === "undefined") return;

  turnstileWidgetId = turnstile.render("#turnstile-widget", {
    sitekey: TURNSTILE_SITEKEY,
    language: document.documentElement.lang,
    callback: token => {
      turnstileToken = token;
      turnstileStatus.hidden = true;
    },
    "expired-callback": () => { turnstileToken = ""; },
    "error-callback": showTurnstileError
  });
};

function resetTurnstile() {
  if (turnstileWidgetId != null && typeof turnstile !== "undefined") {
    turnstile.reset(turnstileWidgetId);
  }
  turnstileToken = "";
}

if (!isLocalTest) {
  const script = document.createElement("script");
  script.src =
    "https://challenges.cloudflare.com/turnstile/v0/api.js" +
    "?onload=onTurnstileLoaded&render=explicit";
  script.async = true;
  script.defer = true;
  script.addEventListener("error", showTurnstileError);
  document.head.appendChild(script);
}
