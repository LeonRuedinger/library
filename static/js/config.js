// Endpoints and public keys used by the "Add books" form.
const GOOGLE_BOOKS_URL = "https://library-google-books.thisamail2.workers.dev/lookup";
const SUBMISSIONS_URL = "https://library-submissions.thisamail2.workers.dev";
const COVER_PROXY_URL = SUBMISSIONS_URL + "/cover";
const STATUS_URL = SUBMISSIONS_URL + "/status";
const TURNSTILE_SITEKEY = "0x4AAAAAAGRIEytKju80-3JK";

const LIBRARY_REVISION_KEY = "library_published_revision";

function withPublishedRevision(url, revision) {
  const target = new URL(url);
  if (revision) target.searchParams.set("v", revision);
  return target;
}

function reloadPublishedLibrary(destination = location.href) {
  const revision = String(Date.now());
  localStorage.setItem(LIBRARY_REVISION_KEY, revision);
  location.replace(withPublishedRevision(destination, revision).href);
}
