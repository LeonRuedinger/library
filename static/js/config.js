// Endpoints and public keys used by the "Add books" form.
const GOOGLE_BOOKS_URL = "https://library-google-books.thisamail2.workers.dev/lookup";
const SUBMISSIONS_URL = "https://library-submissions.thisamail2.workers.dev";
const COVER_PROXY_URL = SUBMISSIONS_URL + "/cover";
const STATUS_URL = SUBMISSIONS_URL + "/status";
const TURNSTILE_SITEKEY = "0x4AAAAAAGRIEytKju80-3JK";

function catalogueText(message, values = {}) {
  const translations = window.catalogueConfig?.translations;
  const translated = translations && Object.hasOwn(translations, message) ? translations[message] : message;
  return translated.replace(/\{(\w+)\}/g, (key, name) => Object.hasOwn(values, name) ? values[name] : key);
}
