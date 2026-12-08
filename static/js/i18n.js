function uiText(text, values = {}) {
  const language = typeof libraryTranslations === "object" ? libraryTranslations : {};
  const translated = Object.hasOwn(language, text) ? language[text] : text;
  return translated.replace(/\{(\w+)\}/g, (token, key) => values[key] ?? token);
}

function uiError(error, fallback) {
  const message = error?.message || fallback;
  const translated = uiText(message);
  return document.documentElement.lang === "de" && translated === message ? uiText(fallback) : translated;
}

(() => {
  const localeRoot = new URL("../../", document.currentScript.src);
  document.addEventListener("DOMContentLoaded", () => {
    const selector = document.getElementById("site-language");
    if (!selector) return;
    selector.addEventListener("change", () => {
      const language = document.documentElement.lang;
      if (selector.value === language) return;
      const base = language === "en" ? new URL("../", localeRoot) : localeRoot;
      const targetRoot = selector.value === "en" ? new URL("en/", base) : base;
      const remap = url => {
        const destination = new URL(targetRoot);
        destination.pathname += url.pathname.slice(localeRoot.pathname.length);
        destination.search = url.search;
        destination.hash = url.hash;
        return destination;
      };
      const target = remap(new URL(location.href));
      const returnTo = target.searchParams.get("return");
      if (returnTo) {
        try {
          const original = new URL(returnTo, localeRoot);
          if (original.origin === localeRoot.origin && original.pathname.startsWith(localeRoot.pathname)) {
            target.searchParams.set("return", remap(original).href);
          }
        } catch {
          target.searchParams.delete("return");
        }
      }
      location.assign(target.href);
    });
  });
})();
