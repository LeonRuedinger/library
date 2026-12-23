// Public Audible requests only. Use the same matching path as /availability.
import { lookupAvailability } from "../availability.mjs";

const [title = "A Court of Thorns and Roses", author = "Sarah J. Maas", language = "en",
  series = title, sequence = "1"] = process.argv.slice(2);
const skip = { status:"unknown" };
const { audible } = await lookupAvailability(title, author, language,
  {bookbeat:skip,storytel:skip}, true, {series,sequence});
const { status, url, title:matched, trace, message } = audible;
console.log(JSON.stringify({title,author,language,series,sequence,status,url,matched,trace,message},null,2));
