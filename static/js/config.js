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

async function compressBookCover(file) {
  if (!file.type.startsWith("image/")) throw new Error(catalogueText("Please select an image file."));
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const maxSize = window.catalogueConfig ? 600 : 1200;
    const scale = Math.min(1, maxSize / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.82);
  } catch {
    throw new Error(catalogueText("Could not load this image."));
  } finally {
    URL.revokeObjectURL(url);
  }
}

function createElement(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
