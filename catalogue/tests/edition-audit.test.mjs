import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {audit,dnbRecords,olRecord,matches,compare} from "../maintenance/edition-audit.mjs";

const isbn="9780747532699";
const book={id:"1",title:"Silver & Poison",author:"Jane Doe",lang:"de",pages:null};
const field=(tag,code,text)=>`<m:datafield tag="${tag}"><m:subfield code="${code}">${text}</m:subfield></m:datafield>`;
const xml=`<s:numberOfRecords>1</s:numberOfRecords><s:record><m:record>
<m:leader>00000nam a2200000 c 4500</m:leader>
<m:controlfield tag="001">123</m:controlfield>
${field("245","a","Silver &amp; Poison")}${field("100","a","Doe, Jane")}
${field("020","a","978-0-7475-3269-9 (Buch)")}${field("041","a","ger")}
${field("300","a","432 Seiten")}${field("338","b","nc")}
</m:record></s:record>`;
const edition={title:book.title,isbn_10:["0747532699"],languages:[{key:"/languages/ger"}],number_of_pages:432};
test("MARC and Open Library normalize author, ISBN and language, excluding digital editions",()=>{
  const [record]=dnbRecords(xml);
  assert.equal(record.id,"123");
  assert.equal(record.pages,432);
  assert.equal(matches(book,record),true);
  assert.deepEqual(record.isbns,[isbn]);
  assert.equal(matches({...book,isbn:"9780261102217"},record),false);
  assert.equal(matches(book,{...record,subtitle:"Band 2"}),false);
  assert.equal(dnbRecords(xml.replace(">nc<",">cr<"))[0].pages,null);
  assert.equal(dnbRecords(xml.replace("432 Seiten","3 CDs"))[0].pages,null);
  assert.throws(()=>dnbRecords("<diagnostic/>"));
  assert.deepEqual(olRecord(edition).isbns,[isbn]);
  assert.equal(olRecord({...edition,physical_format:"Audio CD"}).pages,null);
  assert.equal(compare({dnb:{candidates:[record]},openLibrary:{candidates:[{pages:431,isbns:[isbn]}]}}),"conflict");
});

test("resumes failed providers, compares Google only when checked and invalidates edited books",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"editions-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const output=join(dir,"out.json"),saved=join(dir,"google.json");
  writeFileSync(saved,JSON.stringify({rows:[{...book,status:"no_match"}]}));
  let calls=0;
  const get=name=>async url=>{
    calls++;
    if(name==="dnb") return xml;
    if(String(url).includes("search.json")) return {docs:[{author_name:[book.author],editions:{docs:[{key:"/books/OL1M"}]}}]};
    return edition;
  };
  const failed=await audit([book],output,saved,name=>name==="dnb"?get(name):async()=>{throw Error("HTTP 429")});
  assert.equal(failed.stopped.openLibrary,"HTTP 429");
  const {missing}=await audit([book],output,saved,get);
  assert.equal(calls,3);
  assert.equal(missing.highConfidence,1);
  assert.equal(missing.additionalToGoogle,1);
  assert.equal(missing.decisions.sameEdition,1);
  await audit([book],output,saved,get);
  assert.equal(calls,3);
  await audit([{...book,isbn}],output,saved,get);
  assert.equal(calls,5);
  const {summary,rows}=JSON.parse(readFileSync(output));
  assert.equal(summary.all.providers.google.checked,0);
  assert.equal(rows[0].decision,"exactISBN");
});
