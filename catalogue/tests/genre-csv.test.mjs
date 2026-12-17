import { test } from "node:test";
import assert from "node:assert/strict";
import { catalogueRows } from "../maintenance/genre-csv.mjs";

test("audit reads UTF-8 Windows CSV with quoted fields and no final newline", () => {
  const csv = '\uFEFFtitle,author,publisher,lang\r\n"Die ""Lüge"", I","Anne Lück","A\r\nB",de';
  assert.deepEqual(catalogueRows(csv), [{title:'Die "Lüge", I', author:"Anne Lück", lang:"de"}]);
  assert.throws(() => catalogueRows('title,author,lang\n"broken'), /Unclosed/);
  assert.throws(() => catalogueRows("title,lang"), /columns/);
});
