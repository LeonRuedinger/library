(() => {
  const config = window.catalogueConfig;
  config.worker = "https://library-preview.invalid";
  config.tokenKey = "catalogue-preview-token";
  sessionStorage.setItem(config.tokenKey, "preview");
  const key = "interactive-bookshelf-preview-v1";
  const saved = sessionStorage.getItem(key);
  const books = saved ? JSON.parse(saved) : window.cataloguePreviewBooks;
  const providers = ["audible", "storytel", "bookbeat"];
  const realFetch = window.fetch.bind(window);
  const sample = window.cataloguePreviewBooks.find(book => book.id === "2ym4c");
  const same = (a, b) => (a || "").trim().normalize("NFKC").toLowerCase() ===
    (b || "").trim().normalize("NFKC").toLowerCase();
  const sync = () => sessionStorage.setItem(key, JSON.stringify(books));
  const reply = (data, status = 200) => new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json" },
  });
  const notFound = () => reply({ error: "Book not found in this preview." }, 404);
  const find = (title, author) => books.find(book =>
    same(title, book.title) && (!author || same(author, book.author)));

  function lookup(book) {
    return Object.fromEntries(providers.map(provider => {
      const entry = book?.availability.find(item => item.provider === provider);
      return [provider, entry?.url ? {
        ...entry, status: "found", availability: entry.status, title: book.title,
      } : { status: "not_found" }];
    }));
  }

  window.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.hostname === "library-google-books.thisamail2.workers.dev") {
      if (url.searchParams.get("isbn") !== "9781250857439") return reply({ items: [] });
      return reply({ items: [{ volumeInfo: {
        title: "Divine Rivals", authors: ["Rebecca Ross"], publisher: "Wednesday Books", language: "en",
        imageLinks: { thumbnail: "https://books.google.com/books/content?id=2ym4c" },
      } }] });
    }
    if (url.hostname !== "library-preview.invalid") return realFetch(input, init);
    const body = init.body ? JSON.parse(init.body) : {};
    const method = init.method || "GET";
    if (url.pathname === "/availability") {
      return reply({ ...lookup(find(body.title, body.author) || (same(body.title, sample.title) ? sample : null)),
        receipt: "preview-receipt" });
    }
    if (url.pathname === "/cover-search") {
      const match = find(url.searchParams.get("title"), url.searchParams.get("author"));
      return match && config.covers.includes(match.id)
        ? reply({ cover: `https://books.google.com/books/content?id=${match.id}`, title: match.title, source: "preview catalogue" })
        : reply({ error: "No sample cover. Try Divine Rivals or select a local image." }, 404);
    }
    if (url.pathname === "/cover") {
      const id = new URL(url.searchParams.get("url")).searchParams.get("id");
      return config.covers.includes(id)
        ? realFetch(new URL(`${id}/cover.jpg`, location.href))
        : notFound();
    }
    if (url.pathname === "/catalogue") {
      if (method === "GET") {
        const archived = Number(url.searchParams.get("archived") || "0");
        return reply({ books: books.filter(book => book.archived === archived) });
      }
      if (find(body.title, body.author)) return reply({ error: "Book already exists." }, 409);
      const book = { ...body, id: crypto.randomUUID().replaceAll("-", "").slice(0, 24), archived: 0, lookup_state: "checked",
        availability: [], checked_at: new Date().toISOString(), cover_ref: body.cover ? "d1:jpeg" : null };
      books.unshift(book);
      try {
        sync();
      } catch {
        books.shift();
        return reply({ error: "Preview storage is full. Try a smaller cover." }, 507);
      }
      return reply({ book }, 201);
    }
    const [, , id, operation] = url.pathname.split("/");
    const index = books.findIndex(item => item.id === id);
    if (index === -1) return notFound();
    const book = books[index];
    if (operation === "cover") return book.cover ? realFetch(book.cover) : notFound();
    if (method === "DELETE") {
      books.splice(index, 1);
      sync();
      return new Response(null, { status: 204 });
    }
    if (method === "PATCH") {
      book.archived = Number(body.archived);
      sync();
      return reply({ book });
    }
    return reply({ book, availability: book.availability });
  };
})();
