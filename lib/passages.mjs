import { sectionFragment as evidenceFragment } from './page-url.mjs';
import { queryTerms } from './query-terms.mjs';

const focusedNoise = /^(?:or|as|by|at|from|which|what|was|were|this|that|it|its|[0-9])$/;
const asciiPrintable = /^[\x20-\x7e]+$/;
const escapeRx = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const passagesPlanCache = new Map();

function getPassagesPlan(query, focused) {
  const key = (focused ? '1:' : '0:') + query;
  const hit = passagesPlanCache.get(key);
  if (hit) return hit;
  let terms = queryTerms(query);
  if (focused) {
    const specific = terms.filter(term => !focusedNoise.test(term));
    if (specific.length) terms = specific;
  }
  const weights = terms.map(t => Math.min(6, t.length));
  let rootsRx = null;
  if (terms.length && terms.every(t => asciiPrintable.test(t))) {
    const byLen = terms.slice().sort((a, b) => a.length - b.length);
    const roots = [];
    for (let i = 0; i < byLen.length; i++) {
      const t = byLen[i];
      let subsumed = false;
      for (let j = 0; j < roots.length; j++) {
        if (t.includes(roots[j])) { subsumed = true; break; }
      }
      if (!subsumed) roots.push(t);
    }
    rootsRx = new RegExp(roots.map(escapeRx).join('|'), 'gi');
  }
  const plan = { terms, weights, minimum: focused ? Math.max(1, Math.ceil(terms.length * 0.4)) : 1, rootsRx };
  if (passagesPlanCache.size >= 32) passagesPlanCache.delete(passagesPlanCache.keys().next().value);
  passagesPlanCache.set(key, plan);
  return plan;
}

/** Return literal slices of the reader output. Offsets use JS UTF-16 string indices. */
export function findPassages(text, query, focused = false, searchable = text) {
  const { terms, weights, minimum, rootsRx } = getPassagesPlan(query, focused);
  if (!terms.length) return [];
  const chunks = [];
  const numChunks = Math.ceil(text.length / 640);

  if (rootsRx && text.length >= 2048 && !searchable.includes('\u212A') && !searchable.includes('\u0130')) {
    rootsRx.lastIndex = 0;
    const marked = new Uint8Array(numChunks);
    const denseCutoff = Math.ceil(numChunks / 4);
    let markedCount = 0;
    let dense = false;
    let m;
    while ((m = rootsRx.exec(searchable)) !== null) {
      const hitStart = m.index;
      const hitEnd = hitStart + m[0].length;
      rootsRx.lastIndex = hitStart + 1; // A boundary can bisect overlapping terms.
      const firstChunk = hitEnd > 900 ? Math.floor((hitEnd - 900) / 640) : 0;
      const lastChunk = Math.min(numChunks - 1, Math.floor((hitStart + 1) / 640));
      for (let c = firstChunk; c <= lastChunk; c++) {
        if (!marked[c]) { marked[c] = 1; markedCount++; }
      }
      if (markedCount >= denseCutoff) { dense = true; break; }
      // Any later hit before (lastChunk + 1) * 640 - 1 can only overlap lastChunk or lastChunk - 1.
      if (marked[lastChunk] && (lastChunk === 0 || marked[lastChunk - 1])) {
        const nextPos = (lastChunk + 1) * 640 - 1;
        if (rootsRx.lastIndex < nextPos) rootsRx.lastIndex = nextPos;
      }
    }
    if (!markedCount) return [];
    if (dense) {
      const lowerAll = searchable.toLowerCase();
      const activeTerms = [], activeLens = [], activeWeights = [], nextPos = [];
      for (let i = 0; i < terms.length; i++) {
        const at = lowerAll.indexOf(terms[i]);
        if (at !== -1) {
          activeTerms.push(terms[i]);
          activeLens.push(terms[i].length);
          activeWeights.push(weights[i]);
          nextPos.push(at);
        }
      }
      const count = activeTerms.length;
      if (count < minimum) return [];
      for (let c = 0; c < numChunks; c++) {
        const start = avoidSplit(text, c * 640);
        const end = avoidSplit(text, Math.min(text.length, start + 900));
        let matched = 0, score = 0;
        for (let i = 0; i < count; i++) {
          let at = nextPos[i];
          if (at === -1) continue;
          if (at < start) {
            at = lowerAll.indexOf(activeTerms[i], start);
            nextPos[i] = at;
            if (at === -1) continue;
          }
          if (at + activeLens[i] <= end) {
            matched++;
            score += activeWeights[i];
          }
        }
        if (matched >= minimum) chunks.push({ start, end, score });
      }
    } else {
      for (let c = 0; c < numChunks; c++) {
        if (!marked[c]) continue;
        const start = avoidSplit(text, c * 640);
        const end = avoidSplit(text, Math.min(text.length, start + 900));
        const lower = searchable.slice(start, end).toLowerCase();
        let matched = 0, score = 0;
        for (let i = 0; i < terms.length; i++) {
          if (lower.includes(terms[i])) {
            matched++;
            score += weights[i];
          }
        }
        if (matched >= minimum) chunks.push({ start, end, score });
      }
    }
  } else {
    for (let position = 0; position < text.length; position += 640) {
      const start = avoidSplit(text, position);
      const end = avoidSplit(text, Math.min(text.length, start + 900));
      const lower = searchable.slice(start, end).toLowerCase();
      let matched = 0, score = 0;
      for (let i = 0; i < terms.length; i++) {
        if (lower.includes(terms[i])) {
          matched++;
          score += weights[i];
        }
      }
      if (matched >= minimum) chunks.push({ start, end, score });
    }
  }
  chunks.sort((a, b) => b.score - a.score || a.start - b.start);
  const hits = [];
  for (const chunk of chunks) {
    if (hits.every((h) => h.end <= chunk.start || chunk.end <= h.start))
      hits.push(chunk);
    if (hits.length === 3) break;
  }
  return hits.sort((a, b) => a.start - b.start).map(({ start, end }) => ({
    start,
    end,
    text: text.slice(start, end),
  }));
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
function legacyRfcSection(text, url, fragment, witnessRfcHeadings) {
  const number = /^section-(\d+(?:\.\d+)*)$/u.exec(fragment)?.[1];
  if (!number || !text.startsWith('```')) return;
  const page = new URL(url);
  const rfc = /^\/rfc\/rfc(\d+)\.html$/u.exec(page.pathname)?.[1];
  if (!rfc || !/^(?:www\.)?rfc-editor\.org$/u.test(page.hostname) ||
      /^Request for Comments:[ \t]+(\d+)\b/mu.exec(text.slice(0, 2000))?.[1] !== rfc) return;
  const pair = witnessRfcHeadings?.(number);
  if (pair === null) return; // A real dashed heading is present, but its scope is unproved.
  let start, end;
  if (pair) [start, end] = pair;
  else {
    for (const match of text.matchAll(/^(\d+(?:\.\d+)*)\.[ \t]{2,}([^\s][^\n]{0,150})$/gmu)) {
      if (/(?:\.[ \t]*){3,}|[ \t]{2,}\d+$/u.test(match[2])) continue;
      if (match[1] === number) {
        if (start !== undefined) return;
        start = match.index;
      } else if (start !== undefined && end === undefined && !match[1].startsWith(number + '.')) {
        end = match.index;
      }
    }
  }
  if (start === undefined) return;
  end = avoidSplit(text, Math.min(end ?? text.length, start + 16000));
  return { text: text.slice(start, end), start, end, kind: 'fragment' };
}

const simpleFragmentToken = /^[A-Za-z0-9_.:-]+$/u;

export function evidenceRegion(text, requestedUrl, finalUrl = requestedUrl, witnessAlias, witnessTerm, witnessNamedHeading,
  renderedCode = [], witnessSibling, { witnessHeadingReference, witnessRfcHeadings } = {}) {
  const fragment=evidenceFragment(requestedUrl);
  // Only the renderer can prove this narrow role. A literal fence spelling
  // in HTML prose is not a code marker, and the code itself remains quotable.
  const starts = renderedCode.map(([start]) => start);
  const inCode = renderedCode.length
    ? index => index < (renderedCode[lowerBound(starts, index + 1) - 1]?.[1] ?? -1)
    : () => false;
  let selected;
  if(fragment) {
    const sameDocument=new URL(finalUrl);
    let found=0;
    for(const m of text.matchAll(/\]\(([^)\n]{1,1800})\)/gu)){
      const target = m[1];
      const hashAt = target.indexOf('#');
      if(hashAt < 0 || inCode(m.index))continue;
      const rawHash = target.slice(hashAt + 1);
      if(rawHash !== fragment && simpleFragmentToken.test(rawHash)) continue;
      let link;try{link=new URL(target,finalUrl);}catch{continue;}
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
        selected={start,end,level,prose,definition,named,priority,linkEnd:m.index+m[0].length};
      if(++found>=32)break;
    }
  }
  // A conflicting heading marker is a hint to check ownership, not proof.
  // Check only the winning candidate, never every reference in the document.
  const reference = witnessHeadingReference && selected?.level && !selected.definition &&
    selected.linkEnd < selected.end && witnessHeadingReference(fragment, text.slice(selected.start, selected.end).trim());
  if(!selected || reference){
    const legacy = !reference && fragment && legacyRfcSection(text, finalUrl, fragment, witnessRfcHeadings);
    if (legacy) return legacy;
    // Keep all existing section paths ahead of the narrow leading-name
    // witness. Ordinary linked titles do not pay for a structural scan.
    const structural = !reference && fragment && (witnessTerm?.(fragment) ?? witnessNamedHeading?.(fragment));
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
      const right = { line, at };
      if (!aliasHeading.methodList && witnessAlias(fragment, aliasHeading, right)) end = at;
      else {
        const sibling = witnessSibling?.(fragment, start, aliasHeading, right);
        end = typeof sibling === 'number'
          ? (sibling > aliasHeading.at ? Math.min(sibling, end) : aliasHeading.at)
          : (sibling ? at : aliasHeading.at);
      }
      aliasHeading=undefined;
      break;
    }
    // An empty named alias may precede a real title. Require the HTML witness
    // to certify the next boundary too, not merely the section opening.
    if (named && next && witnessAlias) {
      const gap = following.slice(0, m.index);
      if (/^[\t\n\f\r ]*$/u.test(gap)) {
        aliasHeading = { line, at };
        continue;
      }
      if (witnessSibling && fragment === line.slice(next + 1) + '--' && /^[\t\n\f\r ]*-[\t\n\f\r ]*$/u.test(gap)) {
        aliasHeading = { line, at, methodList: true };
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

export const isQuestionWord = word => questionWords.has(word);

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
function referencePassages(text, scan, refSpecs, chosen) {
  const selected=[];
  const useUnicode = scan.includes('\u017F') || scan.includes('\u212A');
  for(const { flag, expr, qualified, rxFast, rxUnicode } of refSpecs){
    const rx = useUnicode ? rxUnicode : rxFast;
    rx.lastIndex = 0;
    const candidates=[];
    let occurrences=0;
    let m;
    while((m = rx.exec(scan)) !== null){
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
  const len = text.length;
  for(let lineStart = 0; lineStart < len; ){
    let lineEnd = lineStart;
    while (lineEnd < len) {
      const c = text.charCodeAt(lineEnd);
      if (c === 10 || c === 13) break;
      lineEnd++;
    }
    if (lineEnd > lineStart) {
      const rawLine = text.slice(lineStart, lineEnd);
      if (rawLine.includes('```') || (!fence && rawLine.includes(' / ') && rawLine.includes(': '))) {
        const line = rawLine.trim();
        const ticks = line.startsWith('```') ? /^(\x60{3,})/u.exec(line)?.[1].length : 0;
        if (ticks) {
          if (!fence) fence = ticks;
          else if (ticks >= fence && ticks === line.length) fence = 0;
        } else if (!fence && line.length <= 325 && /^[\p{L}\p{N}]/u.test(line)) {
          const cut = line.indexOf(': ');
          if (cut >= 5 && line.slice(cut + 2).trim()) {
            const labels = line.slice(0, cut).split(' / ').map(plain);
            if (labels.length >= 2 && labels.length <= 5 &&
                !labels.some(x => !x || !q.includes(' ' + x + ' ')) &&
                labels.some(x => x.includes(' ') && /\p{L}/u.test(x))) {
              const start = offset + lineStart + rawLine.indexOf(line);
              out.push({ start, end: start + line.length, text: line });
              // A table with more matching cells needs the ordinary wide reader, not a
              // selectively capped handful that could look like the full result set.
              if (out.length > 6) return [];
            }
          }
        }
      }
    }
    lineStart = lineEnd + 1;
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

const linkDestPrecheck = /\]\([ \t]*<?https?:\/\//iu;
const linkDestOnly = /\]\([ \t]*(?:<https?:\/\/[^<>\r\n]*>|https?:\/\/(?:[^\s()<>\x60]|\([^\s()]*\))+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*\)/giu;
const linkDestWithCode = /`+|\r?\n[ \t]*\r?\n|\]\([ \t]*(?:<https?:\/\/[^<>\r\n]*>|https?:\/\/(?:[^\s()<>\x60]|\([^\s()]*\))+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*\)/giu;
const fenceLinePattern = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gmu;
const maskSpaces = m => ' '.repeat(m.length);

// Mask the inline link destinations emitted by readers while retaining offsets.
// Link-like strings in code examples, and URLs written out as prose, are visible.
export function searchableEvidence(text) {
  if (!text.includes('](') || !linkDestPrecheck.test(text)) return text;
  const hideDestinations = prose => {
    if (!prose.includes('](')) return prose;
    if (!prose.includes('`')) return prose.replace(linkDestOnly, maskSpaces);
    const tokens = [...prose.matchAll(linkDestWithCode)];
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
  if (!text.includes('```') && !text.includes('~~~')) return hideDestinations(text);
  const parts = []; let start = 0, open;
  for (const m of text.matchAll(fenceLinePattern)) {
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

const hanChar = /\p{Script=Han}/u;
const asciiWordTerm = /^[a-z0-9]+$/;
const asciiStemTerm = /^[a-z]{3,}$/;
const codeNoisePattern = /^\s*(?:[-*|].*\n){4}/u;

function hasCodeNoisePrefix(scan, start, end) {
  let p = start;
  while (p < end) {
    const c = scan.charCodeAt(p);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || c === 160) {
      p++;
    } else if (c > 127 && /\s/u.test(scan[p])) {
      p++;
    } else {
      if (c !== 45 && c !== 42 && c !== 124) return false;
      return codeNoisePattern.test(scan.slice(start, end));
    }
  }
  return false;
}

const nonAsciiWordChar = /[\p{L}\p{M}\p{N}]/u;

function hasWordBoundary(text, start, end) {
  if (start > 0) {
    const c = text.charCodeAt(start - 1);
    if (c > 127) {
      const ch = c >= 0xdc00 && c <= 0xdfff && start >= 2 ? text.slice(start - 2, start) : text[start - 1];
      if (nonAsciiWordChar.test(ch)) return false;
    }
  }
  if (end < text.length) {
    const c = text.charCodeAt(end);
    if (c > 127) {
      const ch = c >= 0xd800 && c <= 0xdbff && end + 1 < text.length ? text.slice(end, end + 2) : text[end];
      if (nonAsciiWordChar.test(ch)) return false;
    }
  }
  return true;
}
function isAsciiAlnum(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

const evidencePlanCache = new Map();
const clauseSplitPattern = /(?:[,;?，；？！]|\b(?:and|whereas|while)\b|以及|同时|另外)/iu;
const refPattern = /\b[A-Za-z]\w*(?:\.[A-Za-z]\w+)+\b|(?<![\w-])--?[a-z][a-z0-9-]*(?![\w-])|(?<![\w.])\d+\s*(?:=|<>|!=|<=|>=)\s*[A-Z][A-Z0-9_]*\b|\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/gu;

function getEvidencePlan(query) {
  const anchorQuery = query.slice(0, 1800);
  const cached = evidencePlanCache.get(anchorQuery);
  if (cached) return cached;
  const terms = [];
  const seen = new Set();
  for (const part of queryTerms(anchorQuery)) {
    const split = hanChar.test(part) ? [part] : [...part.matchAll(wordPattern)].map(x => x[0]);
    for (const word of split) {
      const k = termKey(word);
      if (!k || questionWords.has(word.toLowerCase()) || seen.has(k) ||
          (k.length < 2 && !hanChar.test(k))) continue;
      seen.add(k); terms.push(k);
      if (terms.length === 36) break;
    }
    if (terms.length === 36) break;
  }
  const id = new Map(terms.map((t, i) => [t, i]));
  const hanTerms = [];
  let nonHanCount = 0, allAsciiNonHan = true;
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i];
    if (hanChar.test(t)) hanTerms.push(i);
    else {
      nonHanCount++;
      if (!asciiWordTerm.test(t)) allAsciiNonHan = false;
    }
  }
  let asciiTermRx = null;
  if (nonHanCount > 0 && allAsciiNonHan) {
    const alts = [];
    for (let i = 0; i < terms.length; i++) {
      const t = terms[i];
      if (hanChar.test(t)) continue;
      if (asciiStemTerm.test(t)) {
        alts.push(t + '[a-z]{0,4}');
        if (t.length >= 4 && t.endsWith('y')) alts.push(t.slice(0, -1) + 'ies');
      } else {
        alts.push(t);
      }
    }
    asciiTermRx = new RegExp('(?<![A-Za-z0-9])(?:' + alts.join('|') + ')(?![A-Za-z0-9])', 'gi');
  }
  const rawAnchors = new Set([
    ...anchorQuery.matchAll(/\b[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+\b/giu),
    ...anchorQuery.matchAll(/--[a-z][a-z0-9-]+/giu),
    ...anchorQuery.matchAll(/\b[A-Z]{2,}(?:\s+[A-Z]{2,}){1,2}\b/gu),
    ...anchorQuery.matchAll(/\b[A-Za-z]+[a-z][A-Z][A-Za-z]+\b/gu),
  ].map(m => m[0]));
  const anchorSpecs = [];
  for (const anchor of [...rawAnchors].filter(x => x.length <= 80).slice(0, 14)) {
    const surface = anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const separated = anchor.replace(/([a-z])([A-Z])/g, '$1 $2');
    const variants = separated !== anchor
      ? [surface, separated.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+') + 's?'] : [surface];
    anchorSpecs.push({
      anchor,
      lower: anchor.toLowerCase(),
      rx: new RegExp('(?<![a-z0-9])(?:' + variants.join('|') + ')(?![a-z0-9])', 'gi'),
    });
  }
  const clauseSpecs = anchorQuery.split(clauseSplitPattern).map(t => {
    const baseIds = [];
    const seenIds = new Set();
    for (const part of queryTerms(t)) {
      const tokens = hanChar.test(part) ? [part] : [...part.matchAll(wordPattern)].map(x => x[0]);
      for (const word of tokens) {
        const j = id.get(termKey(word));
        if (j !== undefined && !seenIds.has(j)) { seenIds.add(j); baseIds.push(j); }
      }
    }
    return { lower: t.toLowerCase(), baseIds };
  });
  const isNumericTerm = terms.map(t => /^[0-9]+$/u.test(t));
  const isGenericFacetTerm = terms.map(t => /^\d+$|^rfc$/i.test(t));
  const refSpecs = [...new Set([...anchorQuery.matchAll(refPattern)].map(m => m[0]))]
    .filter(x => x.length <= 80).slice(0, 12)
    .map(ref => {
      const flag = ref.startsWith('-'), expr = /^\d/u.test(ref), qualified = ref.includes('.');
      const token = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
      return {
        flag, expr, qualified,
        rxFast: new RegExp('(?<![\\w.-])' + token + '(?![\\w.-])', flag || qualified ? 'g' : 'gi'),
        rxUnicode: new RegExp('(?<![\\w.-])' + token + '(?![\\w.-])', flag || qualified ? 'gu' : 'giu'),
      };
    });
  const plan = { terms, id, hanTerms, nonHanCount, asciiTermRx, anchorSpecs, clauseSpecs, isNumericTerm, isGenericFacetTerm, refSpecs };
  if (evidencePlanCache.size >= 32) evidencePlanCache.delete(evidencePlanCache.keys().next().value);
  evidencePlanCache.set(anchorQuery, plan);
  return plan;
}

// An explicit definition request can have high-value named definitions in
// paragraphs that share few of its generic words. Recover just the literal
// definiendum + predicate, not arbitrary occurrences of the term. Preserve
// already-selected citations, joining adjacent/overlapping slices only when
// the entire paragraph is available. This is deliberately a narrow candidate
// tier, not a general claim that all "is" sentences are definitions.
function definitionPassages(text, scan, query, existing) {
  query = query.slice(0, 1800);
  if (!/\b(?:defin(?:e|es|ed|ition|itions)|meaning)\b/i.test(query)) return existing;
  const names = [...new Set(query.match(/\b(?:[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+|[A-Z]{2,})\b/g) ?? [])].slice(0, 8);
  if (!names.length) return existing;
  const remaining = new Map(names.map(name => [name.toLowerCase(), new RegExp(
    '(?<![\\w-])' + escapeRx(name) + '(?![\\w-])', 'i')]));
  const selected = existing.slice();
  const paragraph = /(?:^|\n[ \t]*\n)([^\n](?:[^\n]|\n(?![ \t]*\n))*)/gu;
  for (const m of scan.matchAll(paragraph)) {
    if (!remaining.size) break;
    const body = m[1], start = m.index + m[0].length - body.length;
    const end = start + body.trimEnd().length;
    if (end - start < 40 || end - start > 900 || /\f|^\s*(?:[`|#]|(?:\d+\.)+\s)/u.test(body)) continue;
    const head = body.slice(0, 260).replace(/\s+/gu, ' ').trim()
      .replace(/^(?:[-*o]|\d+[.)])\s+/, '');
    if (!/[.!?]/.test(body)) continue;
    for (const [name, literal] of remaining) {
      const term = literal.exec(head);
      if (!term) continue;
      const prefix = head.slice(0, term.index);
      const after = head.slice(term.index + term[0].length);
      const directSubject = /^(?:(?:an?|the)\s+)?(?:term\s+)?["'“‘`*]*$/i.test(prefix);
      const aliasSubject = /^(?:(?:an?|the)\s+)?(?:term\s+)?["'“‘`*]?[A-Z][\w -]{2,100}["'”’`*]?\s+\($/.test(prefix);
      if (!directSubject && !aliasSubject) continue;
      if (!/^["'”’`*)]*\s+(?:(?:is|are)\s+(?:an?|the)\s+|(?:means?|refers? to|denotes?|is defined as)\s+(?!not\b))/i.test(after)) continue;
      remaining.delete(name);
      if (selected.some(p => p.start <= start && end <= p.end)) break;
      const overlaps = selected.filter(p => p.start < end && start < p.end);
      const lo = Math.min(start, ...overlaps.map(p => p.start));
      const hi = Math.max(end, ...overlaps.map(p => p.end));
      if (hi - lo > 1500) break;
      // The marker is relative to the contiguous source span and lets the
      // existing compact-output policy recognize a definition at small budgets.
      const at = literal.exec(scan.slice(start, end)).index;
      const candidate = {start: lo, end: hi, markerEnd: start - lo + at + term[0].length, extraFacet: true};
      selected.splice(0, selected.length, ...selected.filter(p => !overlaps.includes(p)), candidate);
      break;
    }
  }
  return selected;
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
  const plan = getEvidencePlan(query);
  const { terms: baseTerms, id, hanTerms, nonHanCount, asciiTermRx, anchorSpecs, clauseSpecs, isNumericTerm, isGenericFacetTerm, refSpecs } = plan;
  if (!baseTerms.length) return [];
  const shift = list => list.map(p=>{
    const q=passage(p.start,p.end);
    if(p[EXTRA_FACET])Object.defineProperty(q,EXTRA_FACET,{value:true});
    return q;
  });
  const render = list => definitionPassages(text,scan,query,list).sort((a,b)=>a.start-b.start).map(({start,end,extraFacet,markerEnd})=>{
    const result=passage(start,end);
    if(extraFacet)Object.defineProperty(result,EXTRA_FACET,{value:true});
    if(markerEnd!==undefined)Object.defineProperty(result,DEFINITION_END,{value:markerEnd});
    return result;
  });
  if (baseTerms.length < 3) return render(findPassages(text, query, false, scan));
  const baseTermCount = baseTerms.length;
  const pos = baseTerms.map(() => []);
  for (let h = 0; h < hanTerms.length; h++) {
    const i = hanTerms[h], t = baseTerms[i];
    for (let p = scan.indexOf(t); p >= 0; p = scan.indexOf(t, p + 1)) pos[i].push(p);
  }
  if (nonHanCount > 0) {
    const surfaceToId = new Map();
    const resolveWord = surface => {
      let j = surfaceToId.get(surface);
      if (j === undefined) {
        j = id.get(termKey(surface)) ?? -1;
        surfaceToId.set(surface, j);
      }
      return j;
    };
    if (asciiTermRx && !scan.includes('\u212A')) {
      asciiTermRx.lastIndex = 0;
      let m;
      while ((m = asciiTermRx.exec(scan)) !== null) {
        const surface = m[0];
        const idx = m.index;
        if (!hasWordBoundary(scan, idx, idx + surface.length)) continue;
        const j = resolveWord(surface);
        if (j >= 0) pos[j].push(idx);
      }
    } else {
      for (const word of scan.matchAll(wordPattern)) {
        const j = resolveWord(word[0]);
        if (j >= 0 && !hanChar.test(baseTerms[j])) pos[j].push(word.index);
      }
    }
  }
  const anchors = [];
  for (let a = 0; a < anchorSpecs.length; a++) {
    const spec = anchorSpecs[a];
    spec.rx.lastIndex = 0;
    const at = [];
    let m;
    while ((m = spec.rx.exec(scan)) !== null) at.push(m.index);
    if (at.length) {
      anchors.push(spec);
      pos.push(at);
    }
  }
  const facets = [];
  for (let c = 0; c < clauseSpecs.length; c++) {
    const { lower, baseIds } = clauseSpecs[c];
    const ids = [];
    let hasSpecific = false;
    for (let b = 0; b < baseIds.length; b++) {
      const j = baseIds[b];
      if (pos[j].length) {
        ids.push(j);
        if (!isGenericFacetTerm[j]) hasSpecific = true;
      }
    }
    for (let j = 0; j < anchors.length; j++) {
      if (lower.includes(anchors[j].lower)) {
        ids.push(baseTermCount + j);
        if (!/^\d+$|^rfc$/i.test(anchors[j].anchor)) hasSpecific = true;
      }
    }
    if (ids.length >= 2 && hasSpecific) facets.push(ids);
  }
  const bins=Math.max(1,Math.ceil(text.length/620));
  const weight = new Float64Array(pos.length);
  const activeIds = [], activePos = [], activeWt = [];
  for (let i = 0; i < pos.length; i++) {
    const xs = pos[i];
    let df = 0, lastBin = -1;
    for (let k = 0; k < xs.length; k++) {
      const bin = Math.floor(xs[k] / 620);
      if (bin !== lastBin) { df++; lastBin = bin; }
    }
    const isNum = i < baseTermCount ? isNumericTerm[i] : /^[0-9]+$/u.test(anchors[i - baseTermCount].anchor);
    const w = Math.min(3.8, 0.75 + Math.log1p((bins - df) / (1 + df))) *
      (isNum ? 0.7 : i >= baseTermCount ? 2 : 1);
    weight[i] = w;
    if (xs.length) {
      activeIds.push(i);
      activePos.push(xs);
      activeWt.push(w);
    }
  }
  const chosen=findPassages(text,query,false,scan);
  if (!activeIds.length) return shift(chosen);

  const starts=new Set([0]);
  for(let x=180;x<text.length;x+=180)starts.add(x);
  const newLine = [];
  for (let p = scan.indexOf('\n'); p >= 0; p = scan.indexOf('\n', p)) {
    while (p < scan.length && scan.charCodeAt(p) === 10) p++;
    newLine.push(p);
  }
  const headlines = [];
  const checkHeadingAt = pos => {
    if (pos >= scan.length || scan.charCodeAt(pos) !== 35) return;
    let p = pos + 1;
    while (p < scan.length && p - pos < 6 && scan.charCodeAt(p) === 35) p++;
    if (p < scan.length && scan.charCodeAt(p) === 32) {
      while (p < scan.length && scan.charCodeAt(p) === 32) p++;
      if (p < scan.length && scan.charCodeAt(p) !== 10) headlines.push(pos);
    }
  };
  checkHeadingAt(0);
  for (let i = 0; i < newLine.length; i++) checkHeadingAt(newLine[i]);
  const headingStride=Math.max(1,Math.ceil(headlines.length/360));
  for(let n=0;n<headlines.length;n+=headingStride)starts.add(headlines[n]);
  let anchorBudget=90;
  const orderByWeight = activeIds.slice().sort((a,b)=>weight[b]-weight[a]);
  for(const i of orderByWeight){
    let prior=-10000;
    for(const x of pos[i]){
      if(x-prior<240)continue;
      starts.add(Math.max(0,x-140));starts.add(Math.max(0,x-380));prior=x;
      if(--anchorBudget<=0)break;
    }
    if(anchorBudget<=0)break;
  }

  // Normalize and sort start positions so term and newline cursors advance monotonically.
  const rawStarts = Array.from(starts);
  rawStarts.sort((a, b) => a - b);
  const adjustedStarts = [];
  let nlStartPtr = 0;
  for (let s = 0; s < rawStarts.length; s++) {
    let a = rawStarts[s];
    while (nlStartPtr < newLine.length && newLine[nlStartPtr] < a) nlStartPtr++;
    const line = newLine[nlStartPtr];
    if (line !== undefined && line - a <= 44) a = line;
    if (a > 0 && a < text.length && isAsciiAlnum(text.charCodeAt(a)) && isAsciiAlnum(text.charCodeAt(a - 1))) {
      const floor = Math.max(0, a - 24);
      while (a > floor && isAsciiAlnum(text.charCodeAt(a - 1))) a--;
    }
    a = avoidSplit(text, a);
    adjustedStarts.push(a);
  }
  adjustedStarts.sort((a, b) => a - b);

  const nActive = activeIds.length;
  const ptrs = new Int32Array(nActive);
  const hId = new Int32Array(nActive);
  const hPos = new Int32Array(nActive);
  const hWt = new Float64Array(nActive);
  const maxCand = adjustedStarts.length * 3;
  const cStart = new Int32Array(maxCand);
  const cEnd = new Int32Array(maxCand);
  const cMaskLo = new Int32Array(maxCand);
  const cMaskHi = new Int32Array(maxCand);
  const cExpWt = new Float64Array(maxCand);
  const cScore = new Float64Array(maxCand);
  let candCount = 0;
  let nlTailPtr = 0;
  const windowSizes = [490, 680, 900];

  for (let s = 0; s < adjustedStarts.length; s++) {
    const a = adjustedStarts[s];
    if (s > 0 && a === adjustedStarts[s - 1]) continue;
    const maxEnd = Math.min(text.length, a + 900);
    let count = 0;
    for (let k = 0; k < nActive; k++) {
      const xs = activePos[k];
      let p = ptrs[k];
      while (p < xs.length && xs[p] < a) p++;
      ptrs[k] = p;
      if (p < xs.length && xs[p] < maxEnd) {
        hId[count] = activeIds[k];
        hPos[count] = xs[p];
        hWt[count] = activeWt[k];
        count++;
      }
    }
    if (count === 0) continue;
    // Insertion sort active hits in [a, maxEnd) by first occurrence offset.
    for (let i = 1; i < count; i++) {
      const pVal = hPos[i], idVal = hId[i], wVal = hWt[i];
      let j = i - 1;
      while (j >= 0 && hPos[j] > pVal) {
        hPos[j + 1] = hPos[j];
        hId[j + 1] = hId[j];
        hWt[j + 1] = hWt[j];
        j--;
      }
      hPos[j + 1] = pVal;
      hId[j + 1] = idVal;
      hWt[j + 1] = wVal;
    }
    // Keep nlTailPtr near a + 490 without rescanning from 0.
    const minWindowEnd = Math.min(text.length, a + 490);
    while (nlTailPtr < newLine.length && newLine[nlTailPtr] < minWindowEnd) nlTailPtr++;
    let prevEnd1 = -1, prevEnd2 = -1;
    let cachedNoiseLimit = -1, cachedNoise = 0;
    let prevM = 0, base = 0, maskLo = 0, maskHi = 0, explicitWeight = 0;
    let local = 0, pocketStart = 0;

    for (let si = 0; si < 3; si++) {
      let end = Math.min(text.length, a + windowSizes[si]);
      let nl = nlTailPtr;
      while (nl < newLine.length && newLine[nl] < end) nl++;
      const tail = nl > 0 ? newLine[nl - 1] : undefined;
      if (tail !== undefined && end - tail <= 65 && tail - a > 400) end = tail;
      end = avoidSplit(text, end);
      if (end <= a || end === prevEnd1 || end === prevEnd2) continue;
      if (prevEnd1 < 0) prevEnd1 = end;
      else prevEnd2 = end;

      let m = prevM;
      while (m < count && hPos[m] < end) {
        const j = hId[m];
        if (j < 26) maskLo |= 1 << j;
        else maskHi |= 1 << (j - 26);
        m++;
      }
      if (m === 0) continue;
      // Only maximal intervals [k, r) where a newly added hit at r-1 expands the
      // 260-char window can beat previous pockets (all weights are strictly positive).
      if (m > prevM) {
        // Preserve term-ID summation order: rounding can change citation ties.
        base = 0;
        explicitWeight = 0;
        for (let bits = maskLo; bits; bits &= bits - 1) {
          const j = 31 - Math.clz32(bits & -bits);
          base += weight[j];
          if (j >= baseTermCount) explicitWeight += weight[j];
        }
        for (let bits = maskHi; bits; bits &= bits - 1) {
          const j = 26 + 31 - Math.clz32(bits & -bits);
          base += weight[j];
          if (j >= baseTermCount) explicitWeight += weight[j];
        }
        for (let r = prevM; r < m; r++) {
          const rightPos = hPos[r];
          while (rightPos - hPos[pocketStart] > 260) pocketStart++;
          if (r + 1 < m && hPos[r + 1] - hPos[pocketStart] <= 260) continue;
          let pocket = 0;
          for (let k = pocketStart; k <= r; k++) pocket += hWt[k];
          if (pocket > local) local = pocket;
        }
        prevM = m;
      }
      const noiseLimit = end < a + 340 ? end : a + 340;
      if (noiseLimit !== cachedNoiseLimit) {
        cachedNoiseLimit = noiseLimit;
        cachedNoise = hasCodeNoisePrefix(scan, a, noiseLimit) ? 0.32 : 0;
      }
      cStart[candCount] = a;
      cEnd[candCount] = end;
      cMaskLo[candCount] = maskLo;
      cMaskHi[candCount] = maskHi;
      cExpWt[candCount] = explicitWeight;
      cScore[candCount] = base + 0.46 * local - 0.27 * (end - a) / 900 - cachedNoise;
      candCount++;
    }
  }
  // Keep the stable evidence set available in the saved result. Extra
  // windows fill specific gaps rather than displacing existing citations.
  if (!candCount) return shift(chosen);
  // Favor facet-specific vocabulary, rather than repeatedly choosing a
  // section with many of the overall question's most common words.
  let covLo = 0, covHi = 0;
  for(const q of chosen){
    for(let k=0;k<nActive;k++){
      const j = activeIds[k];
      const xs = activePos[k];
      const at=xs[lowerBound(xs,q.start)];
      if(at!==undefined&&at<q.end){
        if (j < 26) covLo |= 1 << j;
        else covHi |= 1 << (j - 26);
      }
    }
  }
  for(let i=0;i<2;i++){
    const facet=facets[i]??[];
    let facLo = 0, facHi = 0;
    for (let f = 0; f < facet.length; f++) {
      const t = facet[f];
      if (t < 26) facLo |= 1 << t;
      else facHi |= 1 << (t - 26);
    }
    const nChosen = chosen.length;
    let champIdx = -1, best = -Infinity;
    for (let ci = 0; ci < candCount; ci++) {
      const cs = cStart[ci], ce = cEnd[ci];
      let overlaps = false;
      for (let p = 0; p < nChosen; p++) {
        if (cs < chosen[p].end && chosen[p].start < ce) { overlaps = true; break; }
      }
      if (overlaps) continue;
      const mLo = cMaskLo[ci], mHi = cMaskHi[ci];
      let novelty = 0;
      let bits = mLo & ~covLo;
      while (bits) {
        const lsb = bits & -bits;
        novelty += weight[31 - Math.clz32(lsb)];
        bits ^= lsb;
      }
      bits = mHi & ~covHi;
      while (bits) {
        const lsb = bits & -bits;
        novelty += weight[26 + 31 - Math.clz32(lsb)];
        bits ^= lsb;
      }
      let local = 0;
      if ((mLo & facLo) | (mHi & facHi)) {
        for (let f = 0; f < facet.length; f++) {
          const t = facet[f];
          if (t < 26 ? (mLo & (1 << t)) : (mHi & (1 << (t - 26)))) local += weight[t];
        }
      }
      const s = cScore[ci] * 0.72 + novelty * 1.3 + cExpWt[ci] * 0.6 + local * 1.55;
      if (s > best || (s === best && cs < (champIdx >= 0 ? cStart[champIdx] : Infinity))) {
        champIdx = ci;
        best = s;
      }
    }
    if (champIdx < 0) break;
    chosen.push({ start: cStart[champIdx], end: cEnd[champIdx], extraFacet: true });
    covLo |= cMaskLo[champIdx];
    covHi |= cMaskHi[champIdx];
  }
  const additional=referencePassages(text,scan,refSpecs,chosen);
  return render([...chosen,...additional]);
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
