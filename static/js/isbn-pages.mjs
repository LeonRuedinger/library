export function validISBN(isbn) {
  return typeof isbn === "string" && /^97[89]\d{10}$/.test(isbn) &&
    [...isbn].reduce((sum,d,i) => sum + Number(d) * (i % 2 ? 3 : 1),0) % 10 === 0;
}

export function exactEdition(info, isbn) {
  return validISBN(isbn) && Array.isArray(info?.industryIdentifiers) &&
    info.industryIdentifiers.some(id => id?.type === "ISBN_13" &&
      String(id.identifier).replace(/[\s-]/g,"") === isbn);
}

export function pageCount(info) {
  const count = info?.pageCount;
  return Number.isInteger(count) && count > 0 && count <= 100000 ? count : null;
}

export function editionPages(items, isbn) {
  const counts = new Set((Array.isArray(items) ? items : []).map(item => item?.volumeInfo)
    .filter(info => exactEdition(info,isbn)).map(pageCount).filter(Boolean));
  return counts.size === 1 ? [...counts][0] : null;
}
