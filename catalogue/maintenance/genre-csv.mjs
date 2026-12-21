export function catalogueRows(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const csv = text.replace(/^\uFEFF/, "") + "\n";
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (ch === '"') {
      if (quoted && csv[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (ch === "," || ch === "\n" || ch === "\r")) {
      row.push(field);
      field = "";
      if (ch !== ",") {
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else field += ch;
  }
  if (quoted) throw Error("Unclosed quoted CSV field");
  const headers = rows.shift() ?? [];
  const keys = ["title", "author", "lang"];
  if (!keys.every(key => headers.includes(key))) throw Error("CSV requires title, author and lang columns");
  return rows.map(fields => Object.fromEntries(keys.map(key => [key, fields[headers.indexOf(key)] ?? ""])));
}
