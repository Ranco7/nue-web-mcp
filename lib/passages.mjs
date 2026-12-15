import { sectionFragment as evidenceFragment } from './page-url.mjs';
import { queryTerms } from './query-terms.mjs';

/** Return literal slices of the reader output. Offsets use JS UTF-16 string indices. */
export function findPassages(text, query, focused = false, searchable = text) {
  let terms = queryTerms(query);
  if (focused) {
    const specific = terms.filter(term => !/^(?:or|as|by|at|from|which|what|was|were|this|that|it|its|[0-9])$/.test(term));
    if (specific.length) terms = specific;
  }
  const minimum = focused ? Math.max(1, Math.ceil(terms.length * 0.4)) : 1;
  const chunks = [];
  for (let position = 0; position < text.length; position += 640) {
    const start = avoidSplit(text, position);
    const end = avoidSplit(text, Math.min(text.length, start + 900));
    const lower = searchable.slice(start, end).toLowerCase();
    const matches = terms.filter((term) => lower.includes(term));
    if (matches.length >= minimum)
      chunks.push({
        start,
        end,
        score: matches.reduce((n, t) => n + Math.min(6, t.length), 0),
        text: text.slice(start, end),
      });
  }
  chunks.sort((a, b) => b.score - a.score || a.start - b.start);
  const hits = [];
  for (const chunk of chunks) {
    if (hits.every((h) => h.end <= chunk.start || chunk.end <= h.start))
      hits.push(chunk);
    if (hits.length === 3) break;
  }
  return hits.sort((a, b) => a.start - b.start).map(({ score, ...hit }) => hit);
}

// An in-process hint only; it is never returned as part of a quote.
export const EXTRA_FACET = Symbol('extra evidence facet');
export const DEFINITION_END = Symbol('definition marker end');

export { evidenceFragment };
// Sphinx API definitions are rendered as a signature followed by a
// permalink marker, not as Markdown headings. Exclude ordinary links
// such as table-of-contents entries and references in explanatory text.
const definitionName=line=>
  /^(?:(?:async|class|classmethod|staticmethod|property|attribute|exception|data)\s+)*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(?:\([^\n]{0,500}\))?[ \t]*\[¶\]\(/u.exec(line)?.[1];
const headingLevel=line=>{
  const markdown=line.match(/^(#{1,6})[ \t]+/u);
  if(markdown)return markdown[1].length;
  // RFC Editor and similar documents serialize numbered headings as links.
  const numbered=line.match(/^\[(\d+(?:\.\d+)+)\.?[ \t]*\]\(/u);
  return numbered ? numbered[1].split('.').length : 0;
};
const standaloneAnchor = line => /^\[\]\(https?:\/\/[^)\n]+#[^)\n]+\)$/u.test(line);

const sectionLines = text => text.matchAll(/^.*\S.*$/gmu);
export function hasSectionBoundaryText(text) {
  for (const [raw] of sectionLines(text)) {
    const line = raw.trim();
    if (headingLevel(line) || definitionName(line) || standaloneAnchor(line)) return true;
  }
  return false;
}


// The RFC Editor's legacy HTML places numbered headings inside preformatted
// pages. Rendering the code block keeps the heading text but drops its links.
function legacyRfcSection(text, url, fragment) {
  const number = /^section-(\d+(?:\.\d+)*)$/u.exec(fragment)?.[1];
  if (!number || !text.startsWith('```')) return;
  const page = new URL(url);
  const rfc = /^\/rfc\/rfc(\d+)\.html$/u.exec(page.pathname)?.[1];
  if (!rfc || !/^(?:www\.)?rfc-editor\.org$/u.test(page.hostname) ||
      /^Request for Comments:[ \t]+(\d+)\b/mu.exec(text.slice(0, 2000))?.[1] !== rfc) return;
  let start, end;
  for (const match of text.matchAll(/^(\d+(?:\.\d+)*)\.[ \t]{2,}([^\s][^\n]{0,150})$/gmu)) {
    if (/(?:\.[ \t]*){3,}|[ \t]{2,}\d+$/u.test(match[2])) continue;
    if (match[1] === number) {
      if (start !== undefined) return;
      start = match.index;
    } else if (start !== undefined && end === undefined && !match[1].startsWith(number + '.')) {
      end = match.index;
    }
  }
  if (start === undefined) return;
  end = avoidSplit(text, Math.min(end ?? text.length, start + 16000));
  return { text: text.slice(start, end), start, end, kind: 'fragment' };
}

export function evidenceRegion(text, requestedUrl, finalUrl = requestedUrl, witnessAlias, witnessTerm, witnessNamedHeading,
  renderedCode = []) {
  const fragment=evidenceFragment(requestedUrl);
  // Only the renderer can prove this narrow role. A literal fence spelling
  // in HTML prose is not a code marker, and the code itself remains quotable.
  const starts = renderedCode.map(([start]) => start);
  const inCode = index => index < (renderedCode[lowerBound(starts, index + 1) - 1]?.[1] ?? -1);
  let selected;
  if(fragment) {
    const sameDocument=new URL(finalUrl);
    let found=0;
    for(const m of text.matchAll(/\]\(([^)\n]{1,1800})\)/gu)){
      if(!m[1].includes('#') || inCode(m.index))continue;
      let link;try{link=new URL(m[1],finalUrl);}catch{continue;}
      if(evidenceFragment(link.href)!==fragment || link.origin!==sameDocument.origin ||
          link.pathname!==sameDocument.pathname || link.search!==sameDocument.search)continue;
      const start=text.lastIndexOf('\n',m.index)+1;
      const lineEnd=text.indexOf('\n',m.index);
      const end=lineEnd<0?text.length:lineEnd;
      const line=text.slice(start,end).trim();
      const name=definitionName(line);
      // Sphinx sometimes renders only the method's short name in the
      // signature. The same-document permalink carries the qualified ID.
      const definition=(name===fragment || (name && name===fragment.split('.').at(-1))) &&
        text.slice(m.index-2,m.index)==='[¶';
      const level=headingLevel(line);
      const named=standaloneAnchor(line);
      if((!level&&!definition&&!named)||line.length>800)continue;
      const priority=definition?3:level?2:1;
      const after=text.slice(end,Math.min(text.length,end+700));
      const prose=after.replace(/\[[^\n]*?\]\([^)\n]*\)/gu,'').replace(/\s+/gu,' ').trim().length;
      if(!selected||priority>selected.priority||priority===selected.priority&&prose>selected.prose)
        selected={start,end,level,prose,definition,named,priority};
      if(++found>=32)break;
    }
  }
  if(!selected){
    const legacy = fragment && legacyRfcSection(text, finalUrl, fragment);
    if (legacy) return legacy;
    // Keep all existing section paths ahead of the narrow leading-name
    // witness. Ordinary linked titles do not pay for a structural scan.
    const structural = fragment && (witnessTerm?.(fragment) ?? witnessNamedHeading?.(fragment));
    if (structural) {
      const end = avoidSplit(text, Math.min(structural.end, structural.start + 16000));
      return { text: text.slice(structural.start, end), start: structural.start, end, kind: 'fragment' };
    }
    const end=avoidSplit(text,Math.min(text.length,200000));
    return {text:text.slice(0,end),start:0,end,kind:'first_window'};
  }
  const {start,level,definition,named}=selected;
  let end=Math.min(text.length,start+16000);
  const following=text.slice(selected.end,end);
  let aliasHeading;
  for(const m of sectionLines(following)){
    // The scan starts at the end of the selected heading; even an empty
    // section ends at the immediately following sibling.
    if(!m.index || inCode(selected.end + m.index))continue;
    const line=m[0].trim();
    const next=headingLevel(line);
    if (!(definition ? next || definitionName(line)
      : named ? next || standaloneAnchor(line) : next && next <= level)) continue;
    const at=selected.end+m.index;
    if (aliasHeading) {
      end=witnessAlias(fragment,aliasHeading,{line,at}) ? at : aliasHeading.at;
      aliasHeading=undefined;
      break;
    }
    // An empty named alias may precede a real title. Require the HTML witness
    // to certify the next boundary too, not merely the section opening.
    if (named && next && witnessAlias) {
      const gap = following.slice(0,m.index);
      const methodList = /^[\t\n\f\r ]*-[\t\n\f\r ]*$/u.test(gap);
      if (methodList || /^[\t\n\f\r ]*$/u.test(gap)) {
        aliasHeading={line,at,methodList};
        continue;
      }
    }
    end=at;
    break;
  }
  if (aliasHeading) end=aliasHeading.at;
  end=avoidSplit(text,end);
  return {text:text.slice(start,end),start,end,kind:'fragment'};
}

export const OPTION_PREVIEW=Symbol('linked command option definitions');
const optionTerms=q=>[...new Set(q.toLowerCase().replace(/--[a-z][a-z0-9-]*/gu,' ').match(/[a-z]{3,}/gu)??[])]
  .filter(w=>!questionWords.has(w)&&!['git','option','command','flag','does','what','tell','behavior','normally','mean'].includes(w));
export function optionDefinitionPreview(text, url, query) {
  if(query.length>1800 || quotedEvidenceQuery(query) !== undefined)return [];
  const clauses=query.trim().split(/[?？]/u).map(q=>q.trim());
  if(clauses.length!==3||!clauses[0]||!clauses[1]||clauses[2]||
     /[;；]|\b(?:examples?|syntax|version|compatibility|interaction|applied together)\b/iu.test(query))return [];
  const flags=clauses.slice(0,2).map(q=>[...new Set(q.match(/(?<![\w-])--[a-z][a-z0-9-]{1,50}(?![\w-])/gu)??[])]);
  if(flags.some(f=>f.length!==1)||flags[0][0]===flags[1][0])return [];
  let page;try{page=new URL(url);}catch{return [];}
  const byFlag=new Map();
  const fences=text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/gmu);
  let fence=fences.next(), open='';
  for(const m of text.matchAll(/^\[\]\(([^\n)]{1,1200})\)(--[a-z][a-z0-9-]{1,50})[ \t]*$/gmu)){
    if(!flags.some(([f])=>f===m[2]))continue;
    while(!fence.done&&fence.value.index<m.index){
      const [,mark,info]=fence.value;
      if(!open)open=mark;
      else if(mark[0]===open[0]&&mark.length>=open.length&&!info.trim())open='';
      fence=fences.next();
    }
    if(open)continue;
    let target;try{target=new URL(m[1],url);}catch{continue;}
    if(target.origin!==page.origin||target.pathname!==page.pathname||target.search!==page.search||
       !(target.hash==='#'+m[2]||target.hash.endsWith('-'+m[2])))continue;
    if(byFlag.has(m[2]))return [];
    byFlag.set(m[2],m);
  }
  const found=[];
  for(const [i,[flag]] of flags.entries()){
    const m=byFlag.get(flag);
    if(!m)return [];
    // Consecutive long labels share prose that can lead with the opposite
    // variant (for example --commit followed by --no-commit). Don't infer
    // which description applies to a specific label in that group.
    const prefix=text.slice(Math.max(0,m.index-3000),m.index).split('\n');
    for(let j=prefix.length-2;j>=0;j--){
      const label=/^\[\]\([^\n)]{1,1200}\)(-\S+)[ \t]*$/u.exec(prefix[j])?.[1];
      if(!label)break;
      if(label.startsWith('--'))return [];
    }
    const base=m.index+m[0].length;
    const tail=text.slice(base,base+1400);
    const next=tail.search(/^\[\]\([^\n)]{1,1200}\)-|^#{1,6} |^ {0,3}(?:\x60{3,}|~{3,})/mu);
    const bounded=next>=0?tail.slice(0,next):tail;
    const paragraphs=[...bounded.matchAll(/(?:^|\n)[ \t]*\n([\p{L}][^\n]*(?:\n(?!\s*\n)[^\n]+)*)(?=\n[ \t]*\n)/gu)];
    const first=paragraphs[0];
    if(!first||first.index!==0||/^(?:see|for example|this option is similar to)\b/iu.test(first[1])||
       first[1].length<25||first[1].length>460)return [];
    const words=optionTerms(clauses[i]);
    const terms=p=>{
      const visible=p.toLowerCase().replace(/\]\(https?:\/\/[^)\n]+\)/gu,'');
      return words.filter(w=>visible.includes(w)||w.length>=5&&visible.includes(w.slice(0,-1)));
    };
    const hits=terms(first[1]);
    if(hits.length<1||words.length>=4&&hits.length<2)return [];
    // First-paragraph definitions can be qualified by an adjacent paragraph.
    // Keep that literal qualifier if it addresses additional terms from the
    // same question, or abstain if keeping it would cross the bounded preview.
    let last=first;
    for(const paragraph of paragraphs.slice(1)){
      if(terms(paragraph[1]).filter(w=>!hits.includes(w)).length<2)continue;
      const end=base+paragraph.index+paragraph[0].length;
      if(end-m.index>650)return [];
      last=paragraph;
    }
    const end=base+last.index+last[0].length;
    found.push({start:m.index,end,text:text.slice(m.index,end)});
  }
  const sorted=found.sort((a,b)=>a.start-b.start);
  return sorted[0].end<=sorted[1].start?sorted:[];
}

const questionWords = new Set((
  'are was were be being been is a an the this that those these and or do does did ' +
  'it its they their them you your we our us me which what who whom why when how can ' +
  'could should would may might will with without about under during from into upon ' +
  'such even use using used allow allows take takes question compare cite both same ' +
  'please explain tell know want 回答 这道 何时 哪些 是否 什么 怎么 请问'
).split(' '));

function termKey(word) {
  let k = word.toLowerCase();
  if (!/^[a-z]+$/.test(k) || k.length < 4) return k;
  if (k.length > 5 && k.endsWith('ies')) return k.slice(0,-3)+'y';
  if (k.length > 6 && k.endsWith('ing')) {
    k=k.slice(0,-3).replace(/([bdfgmnprt])\1$/u,'$1');
  } else if (k.length > 5 && k.endsWith('ed')) {
    k=k.slice(0,-2).replace(/([bdfgmnprt])\1$/u,'$1');
  } else if (k.length > 5 && /(?:[sxz]|ch|sh)es$/u.test(k)) {
    k=k.slice(0,-2);
  } else if (k.length > 4 && /[^s]s$/u.test(k)) {
    k=k.slice(0,-1);
  }
  return k.length > 4 && k.endsWith('e') ? k.slice(0,-1) : k;
}
const wordPattern = /[\p{L}\p{M}\p{N}]+/gu;
function lowerBound(list, value) {
  let lo=0,hi=list.length;
  while(lo<hi){const i=(lo+hi)>>>1;if(list[i]<value)lo=i+1;else hi=i;}
  return lo;
}
function avoidSplit(text,i) {
  return i > 0 && /[\uDC00-\uDFFF]/u.test(text[i]??'') &&
    /[\uD800-\uDBFF]/u.test(text[i-1]??'') ? i-1 : i;
}

/**
 * A flag, qualified API name or literal expression often occurs in a short
 * definition, while generic query words cluster in examples. Keep those
 * definitions as additional candidates, not replacements for existing quotes.
 */
function referencePassages(text, scan, query, chosen) {
  const pattern=/\b[A-Za-z]\w*(?:\.[A-Za-z]\w+)+\b|(?<![\w-])--?[a-z][a-z0-9-]*(?![\w-])|(?<![\w.])\d+\s*(?:=|<>|!=|<=|>=)\s*[A-Z][A-Z0-9_]*\b|\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/gu;
  const refs=[...new Set([...query.matchAll(pattern)].map(m=>m[0]))].filter(x=>x.length<=80).slice(0,12);
  const selected=[];
  for(const ref of refs){
    // Directives may be case insensitive in prose; CLI options and names are not.
    const flag=ref.startsWith('-'), expr=/^\d/u.test(ref), qualified=ref.includes('.');
    const token=ref.replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/\s+/g,'\\s*');
    const rx=new RegExp('(?<![\\w.-])'+token+'(?![\\w.-])',flag||qualified?'gu':'giu');
    const candidates=[];
    let occurrences=0;
    for(const m of scan.matchAll(rx)){
      if(++occurrences>100)break;
      const lineBase=Math.max(0,m.index-240);
      const lineOffset=scan.slice(lineBase,m.index).lastIndexOf('\n');
      const line=lineOffset<0?lineBase:lineBase+lineOffset+1;
      const next=scan.indexOf('\n',m.index);
      const endLine=next<0?scan.length:next;
      const prefix=scan.slice(line,m.index).trim().replace(/^[#\x60*\[\s]+/gu,'').trim();
      const suffix=scan.slice(m.index+m[0].length,endLine).trim();
      const definition=(lineOffset>=0||lineBase===0) && !prefix && (flag||qualified||/^#{2,6}\s/u.test(scan.slice(line,m.index))) &&
        (qualified ? /^(?:\(|\s*\[|$)/u.test(suffix) : suffix.length<=28);
      if(!definition&&!expr)continue;
      // Enough local prose for qualifiers; skip short symbols found inside
      // shell commands, URLs, and prose examples.
      const start=avoidSplit(text,definition?line:Math.max(line,m.index-55));
      const end=avoidSplit(text,Math.min(text.length,start+(expr?400:qualified?760:600)));
      const body=scan.slice(m.index+m[0].length,end);
      if(!/\p{L}{2}.*\s+\p{L}{2}/u.test(body))continue;
      const stop=/\n\n(?=(?:#{2,6}\s|[A-Za-z]\w*\.[A-Za-z]\w*\(|\s*--?[a-z]\S*\n))/u.exec(body);
      const tightEnd=stop&&stop.index>=45?m.index+m[0].length+stop.index:end;
      let gapStart=start,gapEnd=tightEnd;
      for(const p of [...chosen,...selected]){
        if(p.end<=gapStart||p.start>=gapEnd)continue;
        if(p.start<=m.index && p.end>m.index) {gapStart=gapEnd;break;}
        if(p.end<=m.index)gapStart=Math.max(gapStart,p.end);
        else gapEnd=Math.min(gapEnd,p.start);
      }
      const mark=m.index+m[0].length;
      if(gapEnd-mark<70||gapStart>=gapEnd||gapEnd-gapStart<90)continue;
      candidates.push({start:gapStart,end:gapEnd,markerEnd:mark-gapStart});
    }
    if(candidates.length){
      selected.push({...candidates[0],extraFacet:true});
      if(selected.length===3)break;
    }
  }
  return selected;
}

/**
 * Recover nearby prose when a fixed window lands in the middle of a
 * paragraph. This is a separate continuation tier: the initial quote set
 * retains its old shape and budget priorities.
 */
export const PAGE_EVIDENCE_QUERY = Symbol("per-page evidence query");
// Direct HTML can normalize a cell into "parent / leaf: value". Match
// complete labels, never values or substrings of other customers/editions.
export const TABLE_EVIDENCE = Symbol("normalized table cells");
export function tableAssociationEvidence(text, query, offset=0) {
  if(!text.includes(' / ')||!query||quotedEvidenceQuery(query) !== undefined) return [];
  const plain = t=>t.normalize('NFKC').toLowerCase().match(wordPattern)?.join(' ')??'';
  const q=' '+plain(query.slice(0,1400))+' ';
  const out=[];
  let fence=0;
  for(const row of text.matchAll(/^[^\r\n]+/gmu)){
    const line=row[0].trim();
    const ticks=/^(\x60{3,})/u.exec(line)?.[1].length;
    if(ticks){if(!fence)fence=ticks;else if(ticks>=fence&&ticks===line.length)fence=0;continue;}
    if(fence||line.length>325||!/^[\p{L}\p{N}]/u.test(line))continue;
    const cut=line.indexOf(': ');
    if(cut<5||!line.slice(cut+2).trim())continue;
    const labels=line.slice(0,cut).split(' / ').map(plain);
    if(labels.length<2||labels.length>5||
        labels.some(x=>!x||!q.includes(' '+x+' '))||
        !labels.some(x=>x.includes(' ')&&/\p{L}/u.test(x)))continue;
    const start=offset+row.index+row[0].indexOf(line);
    out.push({start,end:start+line.length,text:line});
    // A table with more matching cells needs the ordinary wide reader, not a
    // selectively capped handful that could look like the full result set.
    if(out.length>6) return [];
  }
  return out;
}
export const NEARBY_EVIDENCE = Symbol("reader snapshot context");
export function nearbyEvidence(text, existing, offset=0, query="") {
  if(!existing.length || quotedEvidenceQuery(query) !== undefined)return [];
  const spans=existing.map(p=>[p.start-offset,p.end-offset]).sort((a,b)=>a[0]-b[0]);
  const gaps=spans.slice(1).map(([a],i)=>[spans[i][1],a]).filter(([a,b])=>b>a&&b-a<=480);
  const ranked=[];
  const terms=queryTerms(query.slice(0,1200)).flatMap(t=>t.split(/[^\p{L}\p{N}]+/u)).slice(0,36)
    .map(t=>t.toLowerCase()).filter(t=>t.length>=3&&!questionWords.has(t));
  for(const [a,b] of spans){
    const floor=Math.max(0,a-1600), ceiling=Math.min(text.length,b+600);
    const local=text.slice(floor,ceiling);
    // A passage needs at least one real paragraph boundary, not an
    // arbitrarily expanded span of a dense single line or table.
    for(const m of local.matchAll(/(?:^|\n[ \t]*\n)([^\n](?:[^\n]|\n(?![ \t]*\n))*)/gu)){
      const inner=m.index+m[0].length-m[1].length;
      const start=floor+inner,rawEnd=start+m[1].length,end=start+m[1].trimEnd().length;
      if((inner===0&&floor>0&&text.slice(Math.max(0,floor-2),floor)!=='\n\n') ||
          (rawEnd===ceiling&&ceiling<text.length) ||
          end-start<90||end-start>1500)continue;
      const body=text.slice(start,end);
      if(!/[.!?。！？]/u.test(body)||/^\s*(?:[`|#]|(?:\[[^\n\]]*\]\([^\n)]*\))\s*$)/u.test(body))continue;
      if(spans.some(([x,y])=>x<=start&&end<=y))continue;
      const overlaps=end>a&&start<b, distance=Math.max(0,a-end,start-b);
      const visible=body.toLowerCase().replace(/\]\(https?:\/\/[^)\s]+\)/gu,'');
      const match=terms.reduce((n,t)=>n+(visible.includes(t)?1:0),0);
      const coversGap=spans.filter(([x,y])=>x<end&&start<y).length>1;
      const bridgesEdge=gaps.some(([x,y])=>start<y&&x<end);
      ranked.push({start,end,score:(overlaps?2:1)-distance/2100+match*0.65+(bridgesEdge?3:0)+(coversGap?1.4:0)});
    }
  }
  ranked.sort((a,b)=>b.score-a.score||a.start-b.start);
  const out=[];
  for(const {start,end} of ranked){
    if(out.some(q=>q.start<end+offset&&start+offset<q.end))continue;
    out.push({start:start+offset,end:end+offset,text:text.slice(start,end)});
    if(out.length>=10)break;
  }
  return out.sort((a,b)=>a.start-b.start);
}

// Mask the inline link destinations emitted by readers while retaining offsets.
// Link-like strings in code examples, and URLs written out as prose, are visible.
export function searchableEvidence(text) {
  if (!/\]\([ \t]*<?https?:\/\//iu.test(text)) return text;
  const hideDestinations = prose => {
    const tokens = [...prose.matchAll(/`+|\r?\n[ \t]*\r?\n|\]\([ \t]*(?:<https?:\/\/[^<>\r\n]*>|https?:\/\/(?:[^\s()<>\x60]|\([^\s()]*\))+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*\)/giu)];
    // Pair identical backtick runs within a paragraph. Unmatched runs are
    // literal; do not let one swallow real links later in the document.
    const next = new Map(), close = [];
    for (let i = tokens.length - 1; i >= 0; i--) {
      const value = tokens[i][0];
      if (value[0] === '`') { close[i] = next.get(value.length); next.set(value.length, i); }
      else if (value[0] !== ']') next.clear();
    }
    const parts = []; let start = 0;
    for (let i = 0; i < tokens.length; i++) {
      if (close[i] !== undefined) { i = close[i]; continue; }
      const m = tokens[i];
      if (m[0][0] !== ']') continue;
      parts.push(prose.slice(start, m.index), ' '.repeat(m[0].length));
      start = m.index + m[0].length;
    }
    return parts.length ? parts.join('') + prose.slice(start) : prose;
  };
  const parts = []; let start = 0, open;
  for (const m of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gmu)) {
    const [,run,info] = m;
    if (!open && !(run[0] === '`' && info.includes('`'))) {
      parts.push(hideDestinations(text.slice(start, m.index)));
      start = m.index; open = run;
    } else if (open && open[0] === run[0] && run.length >= open.length && !info.trim()) {
      const end = m.index + m[0].length;
      parts.push(text.slice(start, end)); start = end; open = undefined;
    }
  }
  parts.push(open ? text.slice(start) : hideDestinations(text.slice(start)));
  return parts.join('');
}

// Only a single wholly quoted query switches to exact lookup. Mixed
// questions and lists of quoted terms keep ordinary relevance retrieval.
export function quotedEvidenceQuery(query) {
  const value = query.trim();
  const quote = ({'"':'"','“':'”','「':'」'})[value[0]];
  if (!quote || value.length <= 2 || value.at(-1) !== quote) return;
  const term = value.slice(1, -1);
  if (term.trim() && !term.includes(quote)) return term;
}

function visibleLiteral(quote, visible, term, from = 0) {
  for (let i = visible.indexOf(term, from); i !== -1; i = visible.indexOf(term, i + 1)) {
    const end = i + term.length;
    if (quote.startsWith(term, i) && avoidSplit(quote, i) === i && avoidSplit(quote, end) === end) return i;
  }
  return -1;
}

/** Read-pages evidence: retain literal offsets while covering distinct query facets. */
export function findEvidencePassages(text, query, offset = 0, visible) {
  if (!text.length || !query.trim()) return [];
  const scan = visible ?? searchableEvidence(text), needle = quotedEvidenceQuery(query);
  if (needle !== undefined) {
    const hits = [];
    for (let from = 0; hits.length < 3;) {
      const start = visibleLiteral(text, scan, needle, from);
      if (start < 0) break;
      from = start + needle.length;
      hits.push({ start: start + offset, end: from + offset, text: text.slice(start, from), queryMatch: 'exact' });
    }
    return hits;
  }
  const target = query.trim();
  const passage = (start, end) => {
    const quote = text.slice(start, end);
    return { start: start + offset, end: end + offset, text: quote,
      queryMatch: visibleLiteral(quote, scan.slice(start, end), target) < 0 ? 'related' : 'exact' };
  };
  const terms=[];
  const seen=new Set();
  for(const part of queryTerms(query.slice(0,1800))) {
    const split=/\p{Script=Han}/u.test(part) ? [part] : [...part.matchAll(wordPattern)].map(x=>x[0]);
    for(const word of split) {
      const k=termKey(word);
      if (!k || questionWords.has(word.toLowerCase()) || seen.has(k) ||
          (k.length<2 && !/\p{Script=Han}/u.test(k))) continue;
      seen.add(k);terms.push(k);
      if(terms.length===36)break;
    }
    if(terms.length===36)break;
  }
  if(!terms.length)return [];
  const shift = list => list.map(p=>{
    const q=passage(p.start,p.end);
    if(p[EXTRA_FACET])Object.defineProperty(q,EXTRA_FACET,{value:true});
    return q;
  });
  if(terms.length<3) return shift(findPassages(text,query,false,scan));
  const pos=terms.map(()=>[]);
  const id=new Map(terms.map((t,i)=>[t,i]));
  for (const word of scan.matchAll(wordPattern)) {
    const j=id.get(termKey(word[0]));
    if(j!==undefined&&!/\p{Script=Han}/u.test(terms[j]))pos[j].push(word.index);
  }
  for(const [i,t] of terms.entries()) {
    if(!/\p{Script=Han}/u.test(t))continue;
    for(let p=scan.indexOf(t);p>=0;p=scan.indexOf(t,p+1))pos[i].push(p);
  }
  // These forms carry intent that cannot be recovered by matching their
  // components independently (e.g. a no-store directive or a Git flag).
  const anchorQuery=query.slice(0,1800);
  const rawAnchors=new Set([
    ...anchorQuery.matchAll(/\b[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+\b/giu),
    ...anchorQuery.matchAll(/--[a-z][a-z0-9-]+/giu),
    ...anchorQuery.matchAll(/\b[A-Z]{2,}(?:\s+[A-Z]{2,}){1,2}\b/gu),
    ...anchorQuery.matchAll(/\b[A-Za-z]+[a-z][A-Z][A-Za-z]+\b/gu),
  ].map(m=>m[0]));
  const anchors=[];
  for(const anchor of [...rawAnchors].filter(x=>x.length<=80).slice(0,14)){
    const surface=anchor.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const separated=anchor.replace(/([a-z])([A-Z])/g,'$1 $2');
    const variants=separated!==anchor
      ? [surface,separated.replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/\s+/g,'\\s+')+'s?'] : [surface];
    const found=new Set();
    const rx=new RegExp('(?<![a-z0-9])(?:'+variants.join('|')+')(?![a-z0-9])','gi');
    for(const m of scan.matchAll(rx)) found.add(m.index);
    if(found.size)anchors.push({anchor,at:[...found].sort((a,b)=>a-b)});
  }
  const baseTermCount=terms.length;
  for(const t of anchors){terms.push(t.anchor);pos.push(t.at);}
  const clauseList=anchorQuery.split(/(?:[,;?，；？！]|\b(?:and|whereas|while)\b|以及|同时|另外)/iu);
  const facets=clauseList.map(t=>{
    const ids=new Set();
    for(const part of queryTerms(t)){
      const tokens=/\p{Script=Han}/u.test(part)?[part]:[...part.matchAll(wordPattern)].map(x=>x[0]);
      for(const word of tokens){const j=id.get(termKey(word));if(j!==undefined&&pos[j].length)ids.add(j);}
    }
    for(const [j,k] of anchors.entries())if(t.toLowerCase().includes(k.anchor.toLowerCase()))ids.add(baseTermCount+j);
    return [...ids];
  }).filter(x=>x.length>=2&&x.some(j=>!/^\d+$|^rfc$/i.test(terms[j])));
  const bins=Math.max(1,Math.ceil(text.length/620));
  const weight=pos.map((xs,i)=>{
    const df=new Set(xs.map(x=>Math.floor(x/620))).size;
    return Math.min(3.8,0.75+Math.log1p((bins-df)/(1+df)))*
      (/^[0-9]+$/u.test(terms[i])?0.7:i>=baseTermCount?2:1);
  });
  const starts=new Set([0]);
  for(let x=180;x<text.length;x+=180)starts.add(x);
  const newLine=[...scan.matchAll(/\n+/gu)].map(x=>x.index+x[0].length);
  const headlines=[...scan.matchAll(/^#{1,6} +[^\n]+/gmu)].map(x=>x.index);
  const headingStride=Math.max(1,Math.ceil(headlines.length/360));
  for(let n=0;n<headlines.length;n+=headingStride)starts.add(headlines[n]);
  let anchorBudget=90;
  for(const i of terms.map((_,i)=>i).sort((a,b)=>weight[b]-weight[a])){
    let prior=-10000;
    for(const x of pos[i]){
      if(x-prior<240)continue;
      starts.add(Math.max(0,x-140));starts.add(Math.max(0,x-380));prior=x;
      if(--anchorBudget<=0)break;
    }
    if(anchorBudget<=0)break;
  }
  const candidate=[];
  const offsets=new Set();
  for(let a of starts) {
    const line=newLine[lowerBound(newLine,a)];
    if(line!==undefined&&line-a<=44)a=line;
    if (a>0 && /[A-Za-z0-9]/u.test(text[a]??'') && /[A-Za-z0-9]/u.test(text[a-1]??'')) {
      const floor=Math.max(0,a-24);
      while (a>floor && /[A-Za-z0-9]/u.test(text[a-1])) a--;
    }
    a=avoidSplit(text,a);
    for (const size of [490,680,900]) {
      let end=Math.min(text.length,a+size);
      const tail=newLine[lowerBound(newLine,end)-1];
      if(tail!==undefined&&end-tail<=65&&tail-a>400)end=tail;
      end=avoidSplit(text,end);
      if(end<=a)continue;
      const key=a+':'+end;if(offsets.has(key))continue;offsets.add(key);
      const hits=[];
      let base=0;
      for(let j=0;j<pos.length;j++){
        const k=lowerBound(pos[j],a);
        if(k<pos[j].length && pos[j][k]<end){
          hits.push([j,pos[j][k]]);
          base+=weight[j];
        }
      }
      if(!hits.length)continue;
      // Reward multiple unique constraints near each other, not repeated
      // topic labels. Penalize only extreme text density or boilerplate length.
      const first=hits.slice().sort((x,y)=>x[1]-y[1]);
      let local=0;
      for(let k=0;k<first.length;k++){
        let pocket=0;
        for(let m=k;m<first.length&&first[m][1]-first[k][1]<=260;m++)pocket+=weight[first[m][0]];
        local=Math.max(local,pocket);
      }
      const codeNoise=/^\s*(?:[-*|].*\n){4}/u.test(scan.slice(a,Math.min(end,a+340)))?0.32:0;
      candidate.push({start:a,end,hits:hits.map(x=>x[0]),score:base+0.46*local-0.27*(end-a)/900-codeNoise});
    }
  }
  // Keep the stable evidence set available in the saved result. Extra
  // windows fill specific gaps rather than displacing existing citations.
  const chosen=findPassages(text,query,false,scan);
  if(!candidate.length)return shift(chosen);
  // Favor facet-specific vocabulary, rather than repeatedly choosing a
  // section with many of the overall question's most common words.
  const covered=new Set();
  for(const q of chosen){
    for(let j=0;j<pos.length;j++){
      const at=pos[j][lowerBound(pos[j],q.start)];
      if(at!==undefined&&at<q.end)covered.add(j);
    }
  }
  for(let i=0;i<2;i++){
    const facet=facets[i]??[];
    let champ,best=-Infinity;
    for(const c of candidate){
      if(chosen.some(p=>c.start<p.end&&p.start<c.end))continue;
      const novelty=c.hits.reduce((v,t)=>v+(covered.has(t)?0:weight[t]),0);
      const explicit=c.hits.filter(t=>t>=baseTermCount).reduce((v,t)=>v+weight[t],0);
      const local=facet.reduce((v,t)=>v+(c.hits.includes(t)?weight[t]:0),0);
      const s=c.score*0.72+novelty*1.3+explicit*0.6+local*1.55;
      if(s>best||(s===best&&c.start<(champ?.start??Infinity))){champ=c;best=s;}
    }
    if(!champ)break;
    chosen.push({...champ, extraFacet:true});for(const t of champ.hits)covered.add(t);
  }
  const additional=referencePassages(text,scan,anchorQuery,chosen);
  return [...chosen,...additional].sort((a,b)=>a.start-b.start).map(({start,end,extraFacet,markerEnd})=>{
    const result=passage(start,end);
    if(extraFacet)Object.defineProperty(result,EXTRA_FACET,{value:true});
    if(markerEnd!==undefined)Object.defineProperty(result,DEFINITION_END,{value:markerEnd});
    return result;
  });
}

// Choose a contiguous extract from the provider's own highlights, retaining provenance.
export function selectSearchExcerpt(raw, query, limit) {
  if (!Number.isInteger(limit) || limit < 2) return '';
  const text = raw.slice(0, 16000).replace(/\s+/gu, ' ').trim();
  if (text.length <= limit) return text;
  const terms = queryTerms(query.slice(0, 1200)).filter(term =>
    term.length > 1 && !/^(?:who|which|does|did|when|where|much|many|can|would|have|what|was|were|que|les|des|est|wie|der|die|das)$/i.test(term)).slice(0,40);
  const numeric = /\b(?:when|how (?:many|old|much)|what (?:year|age|date)|wann|combien|cuándo)\b|何年|多少|哪一年|何时/i.test(query);
  const score = chunk => {
    const lower = chunk.toLowerCase();
    const matched = terms.reduce((sum,term)=>sum+(lower.includes(term)?Math.min(7,term.length):0),0);
    if (!matched) return 0;
    const containsNumber = /(?:\b(?:1[5-9]|20)\d{2}\b|\d+[.,]?\d*\s*(?:%|years|km|年|本|月))/i.test(chunk);
    return matched + (numeric && containsNumber ? 3 : 0);
  };
  let best = text.slice(0,limit);
  let threshold = score(best) + 3;
  for (let i = Math.floor(limit/2); i < text.length; i += Math.floor(limit/2)) {
    let start = i;
    // Avoid splitting Latin words or surrogate pairs at window boundaries.
    while(start < text.length && start < i+32 && /[\p{Script=Latin}\p{N}]/u.test(text[start]) && /[\p{Script=Latin}\p{N}]/u.test(text[start-1])) start++;
    if (/^[\uDC00-\uDFFF]$/.test(text[start] ?? '')) start++;
    const chunk = text.slice(start,start+limit).trim();
    const value = score(chunk);
    if (value > threshold) { best=chunk; threshold=value; }
  }
  return best.replace(/[\uD800-\uDBFF]$/u,'');
}
