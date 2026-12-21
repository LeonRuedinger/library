(() => {
  const providerNames = { audible: "Audible", storytel: "Storytel", bookbeat: "BookBeat" };
  const seriesProviderOrder = ["bookbeat", "audible", "storytel"];

  window.preferredAudiobookSeries = availability => seriesProviderOrder
    .map(provider => availability.find(entry => entry.provider === provider)?.series)
    .find(series => series?.title);

  let open;

  function close(restoreFocus = false) {
    if (!open) return;
    const { button, panel } = open;
    open = null;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (restoreFocus) button.focus();
  }

  document.addEventListener("click", event => {
    if (open && !open.button.parentElement.contains(event.target)) close();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && open?.button.isConnected) {
      event.preventDefault();
      close(true);
    }
  });

  function addPill(container, type, label, description, rows, jump) {
    const wrapper = document.createElement("span");
    wrapper.className = "barcode-duration-wrapper";
    const button = document.createElement("button");
    button.type = "button";
    button.className = `barcode-book-${type}`;
    button.textContent = label;
    button.setAttribute("aria-label", `${description}: ${label}`);
    if (jump) {
      button.setAttribute("aria-controls", "book-series");
      button.addEventListener("click", jump);
      wrapper.append(button);
      container.append(wrapper);
      return;
    }
    button.setAttribute("aria-expanded", "false");
    const panel = document.createElement("span");
    panel.className = `barcode-${type}-popover audiobook-metadata-popover`;
    panel.hidden = true;
    for (const { name, value } of rows) {
      const row = document.createElement("span");
      row.textContent = `${name}: ${value}`;
      panel.append(row);
    }
    button.addEventListener("click", () => {
      if (open?.button === button) {
        close();
        return;
      }
      close();
      panel.hidden = false;
      panel.style.left = "0";
      const bounds = panel.getBoundingClientRect();
      const offset = Math.min(0, document.documentElement.clientWidth - 8 - bounds.right);
      panel.style.left = `${offset}px`;
      button.setAttribute("aria-expanded", "true");
      open = { button, panel };
    });
    wrapper.append(button, panel);
    container.append(wrapper);
  }

  function formatDuration(minutes) {
    const rounded = Math.round(minutes);
    const hours = Math.floor(rounded / 60);
    const remainder = rounded % 60;
    if (hours && remainder) return `${hours} h ${remainder} min`;
    if (hours) return `${hours} h`;
    return `${remainder} min`;
  }

  window.renderAudiobookMetadata = (container, availability, jumpToSeries, savedSeries) => {
    container.replaceChildren();
    const lang = document.documentElement.lang;
    const german = lang === "de";
    const number = new Intl.NumberFormat(lang, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    const results = Object.entries(providerNames).map(([key, name]) => ({
      name, ...availability.find(entry => entry.provider === key),
    }));

    const ratings = results.filter(({ rating }) => Number(rating) > 0 && Number.isFinite(Number(rating)));
    if (ratings.length) {
      const average = ratings.reduce((sum, { rating }) => sum + Number(rating), 0) / ratings.length;
      addPill(container, "rating", `★ ${number.format(average)}`,
        german ? "Hörbuchbewertung" : "Audiobook rating",
        ratings.map(({ name, rating }) => ({ name, value: number.format(rating) })));
    }

    const series = results.filter(entry => entry.series?.title);
    if (series.length || savedSeries) {
      const partLabel = german ? "Teil" : "Part";
      const first = savedSeries ?? window.preferredAudiobookSeries(availability);
      const label = first.sequence != null ? `${partLabel} ${first.sequence}` : (german ? "Reihe" : "Series");
      addPill(container, "series", label, german ? "Hörbuchreihe" : "Audiobook series",
        series.map(({ name, series: info }) => ({
          name, value: info.sequence != null ? `${info.title} · ${partLabel} ${info.sequence}` : info.title,
        })), jumpToSeries);
    }

    const durations = results.filter(({ durationMinutes }) =>
      Number(durationMinutes) > 0 && Number.isFinite(Number(durationMinutes)));
    if (durations.length) {
      const minutes = durations.map(entry => Number(entry.durationMinutes));
      const min = Math.min(...minutes);
      const max = Math.max(...minutes);
      const label = max - min > 10
        ? `${formatDuration(min)} – ${formatDuration(max)}`
        : `~${formatDuration((min + max) / 2)}`;
      addPill(container, "duration", `◴ ${label}`, german ? "Hörbuchdauer" : "Audiobook duration",
        durations.map(({ name, durationMinutes }) => ({ name, value: formatDuration(durationMinutes) })));
    }
  };
})();
