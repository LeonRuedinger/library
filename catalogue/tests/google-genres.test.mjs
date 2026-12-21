import { test } from "node:test";
import assert from "node:assert/strict";
import { googleGenre, isbnGenre } from "../../static/js/google-genres.mjs";

test("specific categories survive generic first labels and duplicates", () => {
  const result = googleGenre({ mainCategory:"Fiction", categories:["Fiction"," Fantasy fiction ", "Fantasy fiction"] });
  assert.deepEqual(result, {labels:["Fiction","Fantasy fiction"], genre:"Fantasy", status:"mapped"});
  assert.equal(googleGenre({mainCategory:"Kriminalromane"}).genre, "Krimi");
  assert.equal(googleGenre({categories:["Young Adult Fiction / Fantasy / Romance"]}).genre, "Romantasy");
  assert.equal(googleGenre({categories:["Biografie","Non-fiction"]}).genre, "Biografie");
  assert.equal(googleGenre({categories:["Science-Fiction"]}).genre, "Science-Fiction");
});

test("incomplete or conflicting categories remain unclassified", () => {
  assert.equal(googleGenre({categories:[null, 8, ""]}).status, "missing");
  assert.equal(googleGenre({categories:["Fiction", "Young Adult Fiction"]}).status, "unmapped");
  assert.equal(googleGenre({categories:["Horror","Romance"]}).status, "ambiguous");
  assert.equal(googleGenre({categories:["Fantasy","Romance"]}).genre, null);
});

test("only records with the scanned ISBN can contribute to the genre", () => {
  const isbn = "9780261102217";
  const item = (identifier, category) => ({ volumeInfo:{
    industryIdentifiers:[{type:"ISBN_13", identifier}], categories:[category]
  }});
  const other = item("9780000000000", "Romance");
  assert.equal(isbnGenre([other],isbn).genre, null);
  const items = [other, item(isbn,"Fiction"), item(isbn,"Fantasy")];
  assert.equal(isbnGenre(items,isbn).genre,"Fantasy");
  assert.equal(isbnGenre([...items,item(isbn,"Horror")],isbn).status,"ambiguous");
});
