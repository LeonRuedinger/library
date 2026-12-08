
const PENDING_KEY = "library_pending_operations";
const ADMIN_TOKEN_KEY = "library_admin_token";
const actionSiteRoot = new URL("../../", document.currentScript.src);
const loadedBuild = document.querySelector('meta[name="library-build"]')?.content;

function getPendingOperations() {
  try {
    return JSON.parse(localStorage.getItem(PENDING_KEY) || "{}");
  } catch {
    return {};
  }
}

function savePendingOperations(operations) {
  localStorage.setItem(PENDING_KEY, JSON.stringify(operations));
}


function setBookProcessing(bookId, action) {
  const wrappers = new Set();
  for (const button of document.querySelectorAll(`[data-book-id="${CSS.escape(bookId)}"]`)) {
    button.disabled = true;
    const wrapper = button.closest(".book-card-wrapper") ?? button.closest("article.card");
    if (wrapper) wrappers.add(wrapper);
  }
  for (const wrapper of wrappers) {
    wrapper.classList.add("is-processing", `is-${action}`);

    const cover = wrapper.querySelector(".cover");
    if (!cover) return;

    const labels = {
      archive: uiText("Archiving…"),
      restore: uiText("Restoring…"),
      delete: uiText("Deleting…"),
      refresh: uiText("Refreshing links…")
    };

    cover.dataset.processingLabel = labels[action] || uiText("Working…");

    if (!cover.querySelector(".processing-book")) {
      const animatedBook = document.createElement("span");
      animatedBook.className = "processing-book";
      animatedBook.setAttribute("aria-hidden", "true");
      cover.appendChild(animatedBook);
    }
  }
}

async function checkWorkflow(runId) {
  const token = sessionStorage.getItem(ADMIN_TOKEN_KEY);

  const response = await fetch(`${SUBMISSIONS_URL}/admin/workflow-status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({ runId })
  });

  const data = await response.json();

  if (response.status === 401) {
    sessionStorage.removeItem(ADMIN_TOKEN_KEY);
    window.location.reload();
    throw new Error("Session expired.");
  }

  if (!response.ok) {
    throw new Error(data.error || uiText("Could not check workflow status."));
  }

  return data;
}

function updateStalePage() {
  const revision = localStorage.getItem(LIBRARY_REVISION_KEY);
  if (!revision) return;
  const target = withPublishedRevision(location.href, revision);
  if (target.href !== location.href) location.replace(target.href);
}

async function publicationReached(bookId, operation) {
  const url = withPublishedRevision(new URL(encodeURIComponent(bookId) + "/", actionSiteRoot), Date.now());
  const response = await fetch(url, { cache: "no-store" });
  if (operation.action === "delete") return response.status === 404 || response.status === 410;
  if (!response.ok) return false;
  const page = new DOMParser().parseFromString(await response.text(), "text/html");
  if (operation.action === "archive" || operation.action === "restore") {
    const expected = operation.action === "archive" ? "restore" : "archive";
    return Boolean(page.querySelector(`[data-book-id="${CSS.escape(bookId)}"][data-admin-action="${expected}"]`));
  }
  const publishedBuild = page.querySelector('meta[name="library-build"]')?.content;
  return Boolean(publishedBuild && publishedBuild !== operation.build);
}

async function pollWorkflow(bookId, runId) {
  while (true) {
    await new Promise(resolve => setTimeout(resolve, 5000));

    // Stop if this operation was removed or replaced.
    const pending = getPendingOperations();

    if (!pending[bookId] || pending[bookId].runId !== runId) {
      return;
    }

    try {
      const data = await checkWorkflow(runId);

      if (data.status !== "completed") {
        continue;
      }

      const operation = pending[bookId];
      if (data.conclusion === "success" && !await publicationReached(bookId, operation)) continue;

      const latest = getPendingOperations();
      if (latest[bookId]?.runId !== runId) return;
      delete latest[bookId];
      savePendingOperations(latest);

      if (data.conclusion === "success") {
        const destination = operation.action === "delete" && location.pathname.split("/").includes(bookId)
          ? actionSiteRoot : location.href;
        reloadPublishedLibrary(destination);
        return;
      }

      const outcome = {
        failure: uiText("Failed"),
        cancelled: uiText("Cancelled"),
        timed_out: uiText("Timed out"),
      }[data.conclusion] || uiText("Unknown result");
      const run = uiText("GitHub Actions run {id}", { id: runId });
      alert(`${uiText("Website rebuild failed")}: ${outcome} · ${run}`);
      window.location.reload();
      return;

    } catch (error) {
      if (error.message === "Session expired.") return;

      console.error("Workflow status check failed:", error);
      // Retry on temporary network/API errors.
    }
  }
}

function renderOperationNotifications() {
  const container = document.getElementById("operation-notifications");
  if (!container) return;

  container.replaceChildren();

  const labels = {
    archive: uiText("Archiving book"),
    restore: uiText("Restoring book"),
    delete: uiText("Deleting book"),
    refresh: uiText("Refreshing audiobook links")
  };

  for (const [bookId, operation] of Object.entries(getPendingOperations())) {
    const notification = document.createElement("div");
    notification.className = "operation-notification";

    const message = document.createElement("span");
    message.textContent =
      `${labels[operation.action] || uiText("Processing book")} (ID: ${bookId})…`;

    const spinner = document.createElement("span");
    spinner.className = "operation-spinner";
    spinner.setAttribute("aria-hidden", "true");

    notification.append(message, spinner);
    container.appendChild(notification);
  }
}

function restorePendingOperations() {
  renderOperationNotifications();

  const pending = getPendingOperations();

  for (const [bookId, operation] of Object.entries(pending)) {
    if (!operation.runId) continue;

    setBookProcessing(bookId, operation.action);
    pollWorkflow(bookId, operation.runId);
  }
}

document.addEventListener("click", event => {
  const link = event.target.closest("a.cardlink, .archive-link, .back-library-link");
  if (link) link.href = withPublishedRevision(link.href, localStorage.getItem(LIBRARY_REVISION_KEY)).href;
});

window.addEventListener("pageshow", updateStalePage);
window.addEventListener("storage", event => {
  if (event.key === LIBRARY_REVISION_KEY) updateStalePage();
});

document.addEventListener("DOMContentLoaded", restorePendingOperations);

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-admin-action]");

  if (!button) return;

  const action = button.dataset.adminAction;
  const bookId = button.dataset.bookId;

  if (!["archive", "restore", "refresh", "delete"].includes(action)) return;

  const labels = {
    archive: uiText("Archive this book?"),
    restore: uiText("Restore this book?"),
    refresh: uiText("Refresh audiobook links for this book?"),
    delete: uiText("PERMANENTLY delete this book? This cannot be undone.")
  };

  if (action !== "refresh" && !confirm(labels[action])) return;

  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = uiText("Working…");

  try {
    const token = sessionStorage.getItem(ADMIN_TOKEN_KEY);

    const response = await fetch(`${SUBMISSIONS_URL}/admin/${action}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`
      },
      body: JSON.stringify({ bookId })
    });

    const data = await response.json();

    if (!response.ok) {
      if (response.status === 401) {
        sessionStorage.removeItem(ADMIN_TOKEN_KEY);
        window.location.reload();
        return;
      }

      throw new Error(data.error || uiText("Request failed."));
    }

    if (!data.runId) {
      throw new Error(uiText("The rebuild started, but GitHub did not return a workflow run ID."));
    }

    const pending = getPendingOperations();

    pending[bookId] = {
      runId: data.runId,
      action,
      build: loadedBuild
    };
    savePendingOperations(pending);
    setBookProcessing(bookId, action);
    renderOperationNotifications();
    pollWorkflow(bookId, data.runId);

  } catch (error) {
    alert(uiError(error, "Request failed."));
    button.disabled = false;
    button.textContent = originalText;
  }
});
