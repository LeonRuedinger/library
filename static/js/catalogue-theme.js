(() => {
  const key = "library-catalogue-theme";
  let saved;
  try {
    saved = localStorage.getItem(key);
  } catch {
    // The automatic theme still works when storage is disabled.
  }

  const preference = matchMedia("(prefers-color-scheme: dark)");
  const automatic = () => preference.matches ? "dark" : "light";
  const explicit = saved === "light" || saved === "dark";
  const root = document.documentElement;
  root.dataset.theme = explicit ? saved : automatic();

  document.addEventListener("DOMContentLoaded", () => {
    const buttons = [...document.querySelectorAll("[data-theme-choice]")];
    let manual = explicit;
    function apply(theme) {
      root.dataset.theme = theme;
      for (const button of buttons) {
        button.setAttribute("aria-pressed", String(button.dataset.themeChoice === theme));
      }
    }
    apply(root.dataset.theme);
    for (const button of buttons) {
      button.addEventListener("click", () => {
        manual = true;
        apply(button.dataset.themeChoice);
        try {
          localStorage.setItem(key, button.dataset.themeChoice);
        } catch {
          // The selected theme remains applied to the current page.
        }
      });
    }
    preference.addEventListener("change", () => {
      if (!manual) apply(automatic());
    });

    const alternate = document.querySelector("a[data-catalogue-language]");
    if (!alternate) return;
    const alternatePage = new URL(alternate.href);

    function updateLanguageLink() {
      const current = new URL(location.href);
      const target = new URL(alternatePage);
      target.search = current.search;
      target.hash = current.hash;
      const returnTo = current.searchParams.get("return");
      if (returnTo && current.pathname.endsWith("/admin.html")) {
        const currentRoot = new URL("./", current);
        const alternateRoot = new URL("./", target);
        const returnUrl = URL.canParse(returnTo, currentRoot) ? new URL(returnTo, currentRoot) : null;
        if (returnUrl?.origin === currentRoot.origin && returnUrl.pathname.startsWith(currentRoot.pathname)) {
          const path = returnUrl.pathname.slice(currentRoot.pathname.length);
          const translatedReturn = new URL(alternateRoot);
          translatedReturn.pathname += path;
          translatedReturn.search = returnUrl.search;
          translatedReturn.hash = returnUrl.hash;
          target.searchParams.set("return", translatedReturn.href);
        }
      }
      alternate.href = target.href;
    }

    updateLanguageLink();
    alternate.addEventListener("pointerdown", updateLanguageLink);
    alternate.addEventListener("focus", updateLanguageLink);
    alternate.addEventListener("click", updateLanguageLink);
    addEventListener("popstate", updateLanguageLink);
  });
})();
