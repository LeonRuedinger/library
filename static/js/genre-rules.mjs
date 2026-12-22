// Ordered by specificity. Never infer a genre from an audience or language label.
const rules = [
  ["Romantasy",[22],/^(romantasy|fantasy romance|romantic fantasy)$/i],
  ["RomCom",[],/^(romcom|romantic comedy|romantische komödien)$/i],
  ["Drama",[158],/^(drama|dramen & theaterstücke|plays & playscripts|schauspiel & theater)$/i],
  ["Lyrik",[159],/^(poesie|poetry|lyrik)$/i],
  ["Kurzgeschichten",[156],/^(short stories|kurzgeschichten)$/i],
  ["True Crime",[55],/^true crime$/i],
  ["Thriller",[13],/^(psychothriller|thrillers?|suspense)$/i],
  ["Krimi",[15,17],/^(krimis?|hobbydetektive|cosy crime|crime fiction|detective fiction)$/i],
  ["Horror",[23],/^(horror|gruselgeschichten)$/i],
  ["Fantasy",[20,162,180],/^(fantasy|high fantasy|cosy fantasy|epic fantasy|urban fantasy|fantasy & magie)$/i],
  ["Science-Fiction",[24],/^science[ -]fiction$/i],
  ["Romance",[27,33,101,178],/^(romance|liebesromane|sports romance|young adult romance|historische liebesromane)$/i],
  ["Historische Romane",[5],/^(historical novels|historische romane)$/i],
  ["Gegenwartsliteratur",[8],/^(contemporary novels|zeitgenössische literatur|samtidsromaner)$/i],
  ["Biografie",[48,49,52],/^(biografien|biographies|biografien & erinnerungen|autobiographies & memoirs)$/i],
  ["Klassiker",[73,89],/^(klassiker|classics|kinderbuchklassiker)$/i],
  ["Sachbuch",[54,110],/^(sachbuch|non-fiction books|non-fiction|ratgeber|persönliche entwicklung)$/i]
];

export function classify(labels = [], ids = []) {
  const matches = rules.filter(([,numbers,re]) => numbers.some(id => ids.includes(id)) ||
    labels.some(label => re.test(label))).map(([name]) => name);
  if (matches.includes("Romantasy") || matches.includes("RomCom")) return matches[0];
  const specific = matches.filter(name => !["Klassiker","Sachbuch","Gegenwartsliteratur"].includes(name));
  if (specific.includes("Thriller") && specific.includes("Krimi")) specific.splice(specific.indexOf("Krimi"),1);
  if (specific.length > 1 || (matches.includes("Historische Romane") && matches.includes("Gegenwartsliteratur"))) return null;
  return matches[0] ?? null;
}

export function chooseGenre(results) {
  const pick = provider => {
    const item = results[provider];
    if (!item || item.status !== "found") return null;
    return classify(item.genreLabels,provider === "bookbeat" ? item.genreIds : []);
  };
  const primary = pick("bookbeat");
  if (primary) return {genre:primary, source:"bookbeat"};
  const audible = pick("audible"), storytel = pick("storytel");
  if (audible && storytel && audible !== storytel) return null;
  if (audible) return {genre:audible,source:"audible"};
  if (storytel) return {genre:storytel,source:"storytel"};
  return null;
}
