#!/usr/bin/env node
// Dual-track model price lookup: official vendor .md docs + free public JSON APIs.
// Fetch the configured documents/catalogs and match model IDs locally.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';

const MODEL_RE=/^[a-z0-9][a-z0-9._:/-]{0,120}$/i;
const DEC_STR_RE=/^(?:(\d+)(?:\.(\d+))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const TIMEOUT_MS=15000;
export const MAX_RATE_DECIMALS=24;
export const RAW_DEC=Symbol('rawDecimal');

export function parseJsonPreserveDecimals(text){
  return JSON.parse(text,(_k,v,ctx)=>{
    if(typeof v==='number'&&ctx&&typeof ctx.source==='string')return {[RAW_DEC]:ctx.source,value:v};
    return v;
  });
}

export function unwrapJsonNumber(v){
  return v&&typeof v==='object'&&RAW_DEC in v?v.value:v;
}

export function parseExactDecimal(input,{maxFracDigits=MAX_RATE_DECIMALS,shiftExp=0,minPositiveExp=-MAX_RATE_DECIMALS}={}){
  let str;
  if(input&&typeof input==='object'&&RAW_DEC in input)str=input[RAW_DEC];
  else if(typeof input==='string')str=input.trim();
  else if(typeof input==='number'){
    if(!Number.isFinite(input)||input<0)return null;
    str=input.toString();
  }else return null;
  const m=DEC_STR_RE.exec(str);
  if(!m)return null;
  const whole=m[1]||'0',frac=m[2]||m[3]||'';
  const expRaw=m[4]?Number(m[4]):0;
  if(!Number.isSafeInteger(expRaw)||Math.abs(expRaw)>10000)return null;
  const trimmedLead=(whole+frac).replace(/^0+/,'');
  if(!trimmedLead){
    if(Math.abs(expRaw)>1000)return null;
    return {sig:0n,exp10:0,fracDigits:0,canonical:'0',isZero:true};
  }
  const stripped=trimmedLead.replace(/0+$/,'');
  const trailingZeros=trimmedLead.length-stripped.length;
  const exp10=expRaw-frac.length+trailingZeros+shiftExp;
  const msDigitPos=exp10+stripped.length-1;
  const fracDigits=exp10<0?-exp10:0;
  if(msDigitPos>12||fracDigits>maxFracDigits||msDigitPos<minPositiveExp)return null;
  let canonical;
  if(exp10>=0){
    canonical=stripped+'0'.repeat(exp10);
  }else{
    const cut=stripped.length+exp10;
    canonical=cut>0?stripped.slice(0,cut)+'.'+stripped.slice(cut):'0.'+'0'.repeat(-cut)+stripped;
  }
  return {sig:BigInt(stripped),exp10,fracDigits,canonical,isZero:false};
}

export function decimalToJsonRate(d){
  if(d.isZero)return 0;
  const n=Number(d.canonical);
  if(Number.isFinite(n)){
    const rt=parseExactDecimal(n,{maxFracDigits:MAX_RATE_DECIMALS,minPositiveExp:-MAX_RATE_DECIMALS});
    if(rt&&rt.canonical===d.canonical)return n;
  }
  return d.canonical;
}

const DEFAULT_ENDPOINTS={
  googleMd:'https://aistudio.google.com/docs/pricing.md',
  openaiMd:'https://developers.openai.com/api/docs/pricing.md',
  anthropicMd:'https://platform.claude.com/docs/en/about-claude/pricing.md',
  openrouter:'https://openrouter.ai/api/v1/models',
  modelsDev:'https://models.dev/api.json'
};

const plainObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&!(RAW_DEC in x);

function allowedUrl(raw,fallback){
  const url=raw||fallback;
  const u=new URL(url);
  if(u.protocol==='https:')return u.href;
  if(u.protocol==='http:'&&(u.hostname==='127.0.0.1'||u.hostname==='localhost'||u.hostname==='[::1]'))return u.href;
  throw Error('Refused non-HTTPS price lookup URL: '+url);
}

export function resolveEndpoints(overrides={}){
  return {
    googleMd:allowedUrl(overrides.googleMd||process.env.PRICE_LOOKUP_GOOGLE_MD_URL,DEFAULT_ENDPOINTS.googleMd),
    openaiMd:allowedUrl(overrides.openaiMd||process.env.PRICE_LOOKUP_OPENAI_MD_URL,DEFAULT_ENDPOINTS.openaiMd),
    anthropicMd:allowedUrl(overrides.anthropicMd||process.env.PRICE_LOOKUP_ANTHROPIC_MD_URL,DEFAULT_ENDPOINTS.anthropicMd),
    openrouter:allowedUrl(overrides.openrouter||process.env.PRICE_LOOKUP_OPENROUTER_URL,DEFAULT_ENDPOINTS.openrouter),
    modelsDev:allowedUrl(overrides.modelsDev||process.env.PRICE_LOOKUP_MODELS_DEV_URL,DEFAULT_ENDPOINTS.modelsDev)
  };
}

export function sanitizeModelId(raw){
  const s=String(raw??'').trim().replace(/^models\//i,'');
  if(!s||!MODEL_RE.test(s)||s.includes('..')||s.includes('//')||/^models\//i.test(s)||/^(?:openai|anthropic|google)\/models\//i.test(s))
    throw Error('Invalid model ID for price lookup: '+String(raw??'').slice(0,64));
  return s;
}

export function inferVendor(modelId){
  const id=String(modelId??'').toLowerCase().replace(/^models\//,'');
  if(id.startsWith('openai/')||/^(gpt-|o[134](?:$|[-.])|codex-|chatgpt-|computer-use-|chat-latest)/.test(id))return 'openai';
  if(id.startsWith('anthropic/')||id.startsWith('claude-'))return 'anthropic';
  if(id.startsWith('google/')||id.startsWith('gemini-'))return 'gemini';
  return null;
}

async function fetchMarkdown(url){
  const res=await fetch(url,{headers:{Accept:'text/markdown, text/plain;q=0.9'},signal:AbortSignal.timeout(TIMEOUT_MS)});
  const ct=res.headers.get('content-type')||'';
  if(!res.ok||!/(text\/markdown|text\/plain)/i.test(ct))throw Error('HTTP '+res.status+' '+ct);
  return res.text();
}

async function fetchJson(url){
  const res=await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(TIMEOUT_MS)});
  const ct=res.headers.get('content-type')||'';
  if(!res.ok||!ct.toLowerCase().includes('json'))throw Error('HTTP '+res.status+' '+ct);
  return parseJsonPreserveDecimals(await res.text());
}

const stripHtml=s=>s.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();
const otherMode=/\b(?:batch|flex|priority|fast|ultrafast)\b/i;
const nonTextPrice=s=>/\b(?:audio|speech|voice|images?|video|vision|tools?|embeddings?|training|storage)\b/i.test(s)&&!/\btext\b/i.test(s);
function priceBoundary(line){
  const s=line.trim().replace(/[*_]/g,'');
  return /^#{1,6}\s/.test(s)?otherMode.test(s):/^(?:batch|flex|priority|fast|ultrafast)\b/i.test(s);
}

// A generic Input/Output header inherits its enclosing modality. Resume at a sibling heading.
function* textPriceLines(lines){
  let skipDepth=0;
  for(const line of lines){
    const h=/^\s*(#{1,6})\s+(.+)$/.exec(line);
    if(h&&(!skipDepth||h[1].length<=skipDepth)){
      skipDepth=nonTextPrice(h[2])?h[1].length:0;
      yield line;
    }else if(!skipDepth)yield line;
  }
}

export function extractGoogleTable(rawMd,modelId){
  const md=String(rawMd??'').replace(/\r\n?/g,'\n');
  const q=modelId.replace(/^google\//i,'').trim().toLowerCase();
  const tag='{#'+q+'}',link='[`'+q+'`](/docs/models/';
  const sections=[];
  for(const m of md.matchAll(/^## (.+)$/gm)){
    sections.push({title:m[1],start:m.index});
  }
  const hits=[];
  for(let i=0;i<sections.length;i++){
    const start=sections[i].start;
    const afterTitle=md.indexOf('\n',start);
    const tailAfter=afterTitle<0?'':md.slice(afterTitle+1);
    const nextAnyHeading=tailAfter.search(/^#{1,2}\s+/m);
    const end=nextAnyHeading<0?md.length:afterTitle+1+nextAnyHeading;
    const sec=md.slice(start,end);
    const ls=sec.split('\n'),h=ls[0].toLowerCase(),intro=ls.slice(0,8).join('\n').toLowerCase();
    if(h.includes(tag)||intro.includes(link))hits.push(sec);
  }
  if(hits.length===0)return {ok:false,reason:'NOT_FOUND'};
  if(hits.length>1)return {ok:false,reason:'AMBIGUOUS'};
  const sec=hits[0],standard=/^[ \t]*Standard[ \t]*$/m.exec(sec);
  if(!standard)return {ok:false,reason:'NO_STANDARD_TABLE'};
  const tail=sec.slice(standard.index+standard[0].length);
  // Modality subheadings belong to Standard. Stop before another pricing
  // mode or unrelated section, including a heading after the first table.
  const boundaries=tail.matchAll(/^[ \t]*(?:#{1,6}[ \t]+(.+)|(?:\*{0,2})(?:Batch|Flex|Priority|Fast|Ultrafast)\b.*)$/gim);
  const stop=boundaries.find(([,title])=>!title||!/^(?:text|audio|video|images?)\b/i.test(title)||otherMode.test(title));
  const std=stop?tail.slice(0,stop.index):tail;
  const tables=[...std.matchAll(/<table\b[^>]*>[\s\S]*?<\/table\s*>/gi)];
  if(!tables.length)return {ok:false,reason:'NO_STANDARD_TABLE'};
  if(std.match(/<\/?table\b/gi).length!==tables.length*2||!tables.every(m=>validGoogleTable(m[0])))
    return {ok:false,reason:'INCOMPLETE_STANDARD_TABLE'};
  const last=tables.at(-1);
  const excerpt=sec.split('\n')[0]+'\n'+std.slice(0,last.index+last[0].length).trim().replace(/\n{2,}/g,'\n');
  return {ok:true,vendor:'gemini',excerpt};
}

function validGoogleTable(table){
  // Expand HTML table cells into a logical grid honoring colspan/rowspan and column-header scopes.
  const parseAttr=(attrs,name)=>{
    const m=new RegExp('\\b'+name+'\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|(\\S+))','i').exec(attrs);
    return m?(m[1]??m[2]??m[3]??'').trim():'';
  };
  const parseSpan=(attrs,name)=>{
    const raw=parseAttr(attrs,name);
    if(!raw)return 1;
    return /^\d+$/.test(raw)?Number(raw):NaN;
  };
  const rawRows=[],rowSection=[],rowGroup=[];
  let secKind='none',group=0;
  for(const m of table.matchAll(/<(thead|tbody|tfoot)\b[^>]*>|<\/(thead|tbody|tfoot)\s*>|<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)){
    if(m[1]){
      if(secKind!=='none')return false;
      secKind=m[1].toLowerCase();group++;continue;
    }
    if(m[2]){
      if(secKind!==m[2].toLowerCase())return false;
      secKind='none';group++;continue;
    }
    const cells=[...m[3].matchAll(/<(t[hd])\b([^>]*)>([\s\S]*?)<\/\1>/gi)].map(c=>({
      tag:c[1].toLowerCase(),
      scope:parseAttr(c[2],'scope').toLowerCase(),
      colspan:parseSpan(c[2],'colspan'),
      rowspan:parseSpan(c[2],'rowspan'),
      text:stripHtml(c[3])
    }));
    if(cells.length){rawRows.push(cells);rowSection.push(secKind);rowGroup.push(group);}
  }
  if(secKind!=='none')return false;
  const grid=[];
  for(let r=0;r<rawRows.length;r++){
    grid[r]??=[];
    let c=0;
    for(const cell of rawRows[r]){
      while(grid[r][c]!==undefined)c++;
      const cs=cell.colspan,rs=cell.rowspan;
      if(!Number.isSafeInteger(cs)||cs<1||cs>20||!Number.isSafeInteger(rs)||rs<1||rs>50||
         r+rs>rawRows.length||rowGroup[r]!==rowGroup[r+rs-1])
        return false;
      for(let dr=0;dr<rs;dr++){
        grid[r+dr]??=[];
        for(let dc=0;dc<cs;dc++){
          if(grid[r+dr][c+dc]!==undefined)return false;
          grid[r+dr][c+dc]={tag:cell.tag,scope:cell.scope,text:cell.text,colspan:cs,rowspan:rs,
            origin:dr===0&&dc===0,rowOrigin:dr===0,colOrigin:dc===0};
        }
      }
      c+=cs;
    }
  }
  const isDenseRow=(row,width)=>{
    if(!row||row.length!==width)return false;
    for(let i=0;i<width;i++)if(row[i]===undefined)return false;
    return true;
  };
  // Bind each data row to its own preceding column-header section and enforce full dense grid consistency.
  let paidSections=0,activePaidCol=-1,activeWidth=-1,hasPaidPrice=false,bodyHeader=null;
  for(let rIdx=0;rIdx<grid.length;rIdx++){
    const row=grid[rIdx],sec=rowSection[rIdx];
    if(bodyHeader!==null&&bodyHeader!==rowGroup[rIdx]){
      if(activePaidCol>=0&&!hasPaidPrice)return false;
      activePaidCol=-1;bodyHeader=null;
    }
    if(sec==='tfoot')continue;
    const originCells=row.filter(c=>c&&c.origin);
    // A full-width label carries no price and leaves the column binding intact.
    // Never skip a partial span, inherited cell, tier header or merged price.
    const title=originCells[0];
    if(otherMode.test(title?.text)||originCells.some(c=>/\bpaid\s*tier\b/i.test(c.text)&&otherMode.test(c.text)))return false;
    if(activePaidCol>=0&&originCells.length===1&&title.colspan>1&&title.colspan===activeWidth&&
       row.length===activeWidth&&title.rowspan===1&&/\p{L}/u.test(title.text)&&
       !/\p{Sc}|\b(?:(?:free|unpaid|paid)(?:\s*tier)?|tier|USD|N\/A)\b/iu.test(title.text)&&!otherMode.test(title.text))continue;
    const hasTh=originCells.some(c=>c.tag==='th');
    const hasExplicitColTh=originCells.some(c=>c.tag==='th'&&(c.scope==='col'||c.scope==='colgroup'));
    const allThOrEmptyTd=originCells.every(c=>c.tag==='th'?(c.scope!=='row'&&c.scope!=='rowgroup'):c.text==='');
    const hasTierLabel=originCells.some(c=>/\b(?:paid|unpaid|free)\s*tier\b/i.test(c.text));
    // Google AI Studio often marks the first <tbody> data row ("Input price" | ... | "$3.00") with <th> cells.
    const tbodyDataRow=sec==='tbody'&&activePaidCol>=0&&!hasExplicitColTh&&!hasTierLabel&&
      (title?.scope==='row'||/\b(?:input|output|price|cost|caching|session time)\b/i.test(title?.text));
    const isColumnHeader=hasTierLabel||hasTh&&!tbodyDataRow&&(sec==='thead'||hasExplicitColTh||allThOrEmptyTd);
    if(isColumnHeader){
      // Allow legitimate horizontal colspan on the header row itself, but never vertical rowspan bleeding from an earlier row.
      if(row.some(c=>c&&!c.rowOrigin)||!isDenseRow(row,row.length))return false;
      if(activePaidCol>=0&&!hasPaidPrice)return false;
      bodyHeader=sec==='tbody'?rowGroup[rIdx]:null;
      activePaidCol=-1;activeWidth=row.length;hasPaidPrice=false;
      const matches=[];
      row.forEach((cell,idx)=>{
        if(cell&&cell.origin&&cell.tag==='th'&&cell.scope!=='row'&&cell.scope!=='rowgroup'&&
           /\bpaid\s*tier\b/i.test(cell.text)&&!/\bunpaid\b/i.test(cell.text))
          matches.push({idx,colspan:cell.colspan});
      });
      if(matches.length>1||(matches.length===1&&matches[0].colspan>1))return false;
      if(matches.length===1){
        paidSections++;
        activePaidCol=matches[0].idx;
      }
      continue;
    }
    if(activePaidCol<0)continue;
    if(!isDenseRow(row,activeWidth))return false;
    const cell=row[activePaidCol];
    if(!cell||cell.colspan>1)return false;
    const priceTag=cell.tag==='td'||(tbodyDataRow&&cell.tag==='th'&&!cell.scope);
    if(cell.origin&&priceTag&&/(?:\$\s*\d|^free(?: of charge)?$)/i.test(cell.text))hasPaidPrice=true;
  }
  return paidSections>0&&(activePaidCol<0||hasPaidPrice);
}

function splitMarkdownRow(line){
  const s=line.trim();
  const cells=[];
  let cur='',bs=0;
  for(let i=0;i<s.length;i++){
    const ch=s[i];
    if(ch==='\\'){cur+=ch;bs++;continue;}
    if(ch==='|'&&(bs%2===0)){
      cells.push(cur.trim());
      cur='';
      bs=0;
      continue;
    }
    cur+=ch;
    bs=0;
  }
  cells.push(cur.trim());
  if(s.startsWith('|'))cells.shift();
  if(cells.length&&cells[cells.length-1]===''&&s.endsWith('|')){
    let k=s.length-2,trailBs=0;
    while(k>=0&&s[k]==='\\'){trailBs++;k--;}
    if(trailBs%2===0)cells.pop();
  }
  return cells;
}

function isSeparatorRow(cols){
  return cols.length>0&&cols.every(c=>/^:?-{3,}:?$/.test(c));
}

function parsePriceTableHeader(headerLine,{grouped=false,allowShortLongPairs=false}={}){
  const hCols=splitMarkdownRow(headerLine).map(c=>c.toLowerCase());
  const modelCol=grouped?1:0;
  if(hCols.length<modelCol+3||!/^model\b/.test(hCols[modelCol])||grouped&&hCols[0]!=='category')return null;
  const plainIn=[],plainOut=[],shortIn=[],shortOut=[],longIn=[],longOut=[];
  for(let i=modelCol+1;i<hCols.length;i++){
    const c=hCols[i];
    const isCache=/\b(?:cach(?:e[ds]?|ing)|writes?)\b/.test(c);
    const hasIn=/\binput\b/.test(c),hasOut=/\boutput\b/.test(c);
    if(isCache||nonTextPrice(c)||(hasIn&&hasOut)||(!hasIn&&!hasOut))continue;
    if(otherMode.test(c))return null;
    const isShort=/\bshort\b/.test(c),isLong=/\blong\b/.test(c);
    if((isShort||isLong)&&(!allowShortLongPairs||isShort===isLong||!/\b(?:short|long)\s+context\b/.test(c)))return null;
    if(hasIn)(isShort?shortIn:isLong?longIn:plainIn).push(i);
    if(hasOut)(isShort?shortOut:isLong?longOut:plainOut).push(i);
  }
  const header={modelCol,colCount:hCols.length,modality:hCols.indexOf('modality'),
    mode:hCols.findIndex(c=>/^(?:(?:service |pricing )?(?:mode|tier)|speed)$/.test(c))};
  if(plainIn.length===1&&plainOut.length===1&&!shortIn.length&&!shortOut.length&&!longIn.length&&!longOut.length)
    return {...header,inCol:plainIn[0],outCol:plainOut[0]};
  if(!plainIn.length&&!plainOut.length&&shortIn.length===1&&shortOut.length===1&&longIn.length===1&&longOut.length===1)
    return {...header,inCol:shortIn[0],outCol:shortOut[0],longInCol:longIn[0],longOutCol:longOut[0]};
  return null;
}

function standardTextRow(cols,hdr){
  return (hdr.modality<0||/^text$/i.test(cols[hdr.modality]))&&
    (hdr.mode<0||/^standard$/i.test(cols[hdr.mode]));
}

const pricePair=(a,b)=>/\$\s*\d/.test(a)&&/\$\s*\d/.test(b);
const blankPair=(a,b)=>a==='-'&&b==='-';

export function extractOpenAiRow(rawMd,modelId){
  const lines=String(rawMd??'').replace(/\r\n?/g,'\n').split('\n');
  const q=modelId.replace(/^openai\//i,'').trim().toLowerCase();
  let previous='',active=false,grouped=false,sawStandard=false;
  let h='',hdr=null,state='none';
  const hits=[];
  let rule=[],canReadRule=true;
  for(const l of textPriceLines(lines)){
    const s=l.trim();
    if(!s){state='none';continue;}
    const prev=previous;
    previous=s;
    if(/^#{1,3}\s/.test(s)||priceBoundary(s)){
      // Grouped tables share their heading across service tiers. The tab label must be adjacent.
      grouped=s==='### Grouped Pricing Table data';
      active=grouped?/^Standard$/i.test(prev):s==='### Standard pricing data'&&!priceBoundary(prev);
      if(active)sawStandard=true;
      else rule=[];
      canReadRule=!active&&!priceBoundary(s);
      state='none';
      continue;
    }
    if(/^Standard$/i.test(s)&&!canReadRule){rule=[];canReadRule=true;active=false;}
    if(canReadRule&&s.includes('Long')&&!s.startsWith('|')&&!otherMode.test(s))rule.push(s);
    if(!active)continue;
    if(!s.startsWith('|')){state='none';continue;}
    const cols=splitMarkdownRow(l);
    const looksLikeHeader=grouped?/^category$/i.test(cols[0])&&/^model\b/i.test(cols[1]):/^model\b/i.test(cols[0]);
    if(state==='none'||looksLikeHeader){
      hdr=parsePriceTableHeader(l,{grouped,allowShortLongPairs:!grouped});
      h=l;
      state=hdr?'expectSep':'skipTable';
      continue;
    }
    if(state==='expectSep'){
      state=isSeparatorRow(cols)&&cols.length===hdr.colCount?'rows':'skipTable';
      continue;
    }
    if(state!=='rows')continue;
    if(isSeparatorRow(cols)){state='skipTable';continue;}
    if(cols.length!==hdr.colCount||!standardTextRow(cols,hdr))continue;
    const label=/^([^()]+?)(?:\s*\(([^()]+)\))?$/.exec(cols[hdr.modelCol]);
    if(!label||label[1].trim().toLowerCase()!==q)continue;
    const qual=label[2]?.trim().toLowerCase()||'';
    const category=grouped?stripHtml(cols[0]).toLowerCase():'';
    if(otherMode.test(qual)||otherMode.test(category)||nonTextPrice(qual)||nonTextPrice(category)||grouped&&!category)continue;
    const context=qual==='short context'||qual==='long context';
    if(grouped&&qual&&!context)continue;
    const a=cols[hdr.inCol],b=cols[hdr.outCol];
    if(!pricePair(a,b)&&!(grouped&&qual==='long context'&&blankPair(a,b)))continue;
    if(hdr.longInCol!==undefined){
      const li=cols[hdr.longInCol],lo=cols[hdr.longOutCol];
      if(!pricePair(li,lo)&&!blankPair(li,lo))continue;
    }
    hits.push({hdr,h,line:l,grouped,qual,category,context,rule});
  }
  if(!sawStandard)return {ok:false,reason:'NO_STANDARD_SECTION'};
  if(!hits.length)return {ok:false,reason:'NOT_FOUND'};
  const [first,second]=hits;
  if(hits.length===1&&first.context)return {ok:false,reason:'INCOMPLETE_CONTEXT_PAIR'};
  if(hits.length>1&&!(hits.length===2&&first.grouped&&first.hdr===second.hdr&&
    first.category===second.category&&first.context&&second.context&&first.qual!==second.qual))
    return {ok:false,reason:'AMBIGUOUS'};
  return {ok:true,vendor:'openai',excerpt:[...first.rule,first.h,...hits.map(x=>x.line)].join('\n')};
}

function parseTierRange(labelText){
  const m=/\(([^()]+)\)\s*$/.exec(labelText);
  if(!m)return null;
  const q=m[1].trim().toLowerCase().replace(/\s+/g,' ');
  // Require a complete token interval. "over" inside another word or a request count is not a context tier.
  const rm=/^(?:for prompts? )?(<=|>=|≤|≥|<|>|up to|over|above|at most|at least)\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?: ?([km]))?(?: (tokens?|prompts?|context(?: length)?))?$/.exec(q);
  if(!rm||(!rm[3]&&!rm[4]))return null;
  const d=parseExactDecimal(rm[2].replace(/,/g,''),{shiftExp:rm[3]==='m'?6:rm[3]==='k'?3:0});
  if(!d||d.fracDigits||d.isZero)return null;
  const threshold=Number(d.canonical),op=rm[1];
  if(op==='<='||op==='≤'||op==='up to'||op==='at most')return {lo:0,hi:threshold};
  if(op==='<')return {lo:0,hi:threshold-1};
  if(op==='>'||op==='over'||op==='above')return {lo:threshold+1,hi:Infinity};
  return {lo:threshold,hi:Infinity};
}

export function extractAnthropicRows(rawMd,modelId){
  const md=String(rawMd??'').replace(/\r\n?/g,'\n');
  const norm=x=>{
    let name='',depth=0;
    for(const c of x){
      if(c==='(')depth++;
      else if(c===')'){if(!depth)return '';depth--;}
      else if(!depth)name+=c;
    }
    return depth?'':name.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  };
  const q=norm(modelId.replace(/^anthropic\//i,''));
  const headingMatch=/^## Model pricing[ \t]*$/m.exec(md);
  if(!headingMatch)return {ok:false,reason:'NO_MODEL_PRICING_SECTION'};
  const a=headingMatch.index,afterHead=a+headingMatch[0].length;
  const rest=md.slice(afterHead);
  const nextHeading=rest.search(/^#{1,2}\s+/m);
  const ls=[...textPriceLines((nextHeading<0?md.slice(a):md.slice(a,afterHead+nextHeading)).split('\n'))];
  const boundary=ls.findIndex(priceBoundary);
  if(boundary>=0)ls.length=boundary;
  let sawModelHeader=false,sawValidHeader=false;
  let curH='',hdr=null,state='none';
  const hits=[];
  for(const l of ls){
    if(!l.trim().startsWith('|')){state='none';curH='';hdr=null;continue;}
    const cols=splitMarkdownRow(l);
    if(state==='none'||(cols.length>=2&&/^model\b/i.test(cols[0]))){
      if(cols.length>=2&&/^model\b/i.test(cols[0])){
        sawModelHeader=true;
        hdr=parsePriceTableHeader(l);
        if(hdr){curH=l;state='expectSep';}
        else{curH='';state='skipTable';}
      }else{
        curH='';hdr=null;state='skipTable';
      }
      continue;
    }
    if(state==='expectSep'){
      if(isSeparatorRow(cols)&&cols.length===hdr.colCount){sawValidHeader=true;state='rows';}
      else{hdr=null;curH='';state='skipTable';}
      continue;
    }
    if(state!=='rows'||!hdr)continue;
    if(isSeparatorRow(cols)){hdr=null;curH='';state='skipTable';continue;}
    if(cols.length!==hdr.colCount||!standardTextRow(cols,hdr)||otherMode.test(cols[0])||nonTextPrice(cols[0]))continue;
    if(!pricePair(cols[hdr.inCol],cols[hdr.outCol]))continue;
    if(q.length&&norm(cols[0])===q)hits.push({hdr,h:curH,line:l,label:cols[0]});
  }
  if(!sawModelHeader)return {ok:false,reason:'NO_TABLE_HEADER'};
  if(!sawValidHeader)return {ok:false,reason:'INVALID_TABLE_HEADER'};
  if(!hits.length)return {ok:false,reason:'NOT_FOUND'};
  const formatHits=()=>{
    const out=[];
    let lastH='';
    for(const item of hits){
      if(item.h!==lastH){out.push(item.h);lastH=item.h;}
      out.push(item.line);
    }
    return out;
  };
  // Multiple rows are only accepted when their parsed context-window intervals are mutually disjoint.
  if(hits.length>1){
    const ranges=hits.map(item=>item.hdr===hits[0].hdr&&parseTierRange(item.label));
    if(ranges.some(r=>!r))return {ok:false,reason:'AMBIGUOUS',excerpt:formatHits().join('\n')};
    const sorted=[...ranges].sort((x,y)=>x.lo-y.lo||x.hi-y.hi);
    for(let i=1;i<sorted.length;i++){
      if(sorted[i].lo<=sorted[i-1].hi)return {ok:false,reason:'AMBIGUOUS',excerpt:formatHits().join('\n')};
    }
  }
  return {ok:true,vendor:'anthropic',excerpt:[...formatHits(),...ls.filter(l=>l.startsWith('*<sup>'))].join('\n')};
}

export async function lookupOfficialDoc(modelId,vendor='auto',endpoints=resolveEndpoints(),cache=new Map()){
  const clean=sanitizeModelId(modelId);
  const resolved=vendor==='auto'?inferVendor(clean):vendor;
  if(!['openai','anthropic','gemini'].includes(resolved))
    return {ok:false,vendor:resolved||null,reason:'UNSUPPORTED_VENDOR'};
  const urlMap={openai:endpoints.openaiMd,anthropic:endpoints.anthropicMd,gemini:endpoints.googleMd};
  const url=urlMap[resolved];
  let md=cache.get(url);
  if(md===undefined){
    md=await fetchMarkdown(url);
    cache.set(url,md);
  }
  const res=resolved==='gemini'?extractGoogleTable(md,clean):
    resolved==='openai'?extractOpenAiRow(md,clean):extractAnthropicRows(md,clean);
  return {...res,vendor:resolved,url};
}

function toPer1M(v){
  // OpenRouter prices are USD per token; exact decimal shift by +6 -> USD per 1M.
  // Reject positive prices below 1e-18 USD/token (1e-12 USD/1M) or exceeding 24 fractional digits.
  const d=parseExactDecimal(v,{maxFracDigits:MAX_RATE_DECIMALS,shiftExp:6,minPositiveExp:-12});
  return d?decimalToJsonRate(d):null;
}

function parseOptionalPer1M(obj,key){
  if(!Object.hasOwn(obj,key)||obj[key]===undefined)return {present:false,value:null};
  if(obj[key]===null)return {present:true,explicitNull:true,value:null};
  const r=toPer1M(obj[key]);
  if(r===null)return {present:true,invalid:true};
  return {present:true,value:r};
}

function simpleCondition(value){
  const scalar=v=>typeof v==='string'?Boolean(v.trim()):typeof v==='boolean'||Number.isFinite(unwrapJsonNumber(v));
  return Array.isArray(value)?value.length>0&&value.every(scalar):scalar(value);
}

function parseOpenRouterEntry(m,url){
  const p=m?.pricing;
  if(!plainObject(p))return {ok:false,reason:'NO_PRICING',id:m?.id,url};
  if(!Object.hasOwn(p,'prompt')||!Object.hasOwn(p,'completion')||p.prompt==null||p.completion==null)
    return {ok:false,reason:'NO_PRICING',id:m.id,url};
  const u=toPer1M(p.prompt),o=toPer1M(p.completion);
  if(u===null||o===null)return {ok:false,reason:'DYNAMIC_OR_INVALID_PRICING',id:m.id,url};
  const rRes=parseOptionalPer1M(p,'input_cache_read');
  const wRes=parseOptionalPer1M(p,'input_cache_write');
  if(rRes.invalid||wRes.invalid)return {ok:false,reason:'INVALID_CACHE_PRICING',id:m.id,url};
  const r=rRes.value,w=wRes.value;
  const rule={rates:[u,r,w,o]};
  const overridesRaw=[];
  let unsupportedOverride=false,baseOnly=false;
  const condKeys=['min_prompt_tokens','utc_start','utc_end','utc_days'];
  const priceKeys=['prompt','input_cache_read','input_cache_write','completion'];
  if(p.overrides!==undefined&&p.overrides!==null){
    if(!Array.isArray(p.overrides))return {ok:false,reason:'UNSUPPORTED_OVERRIDE',source:'openrouter',url,matchedId:m.id};
    const pureLong=[],thresholds=[];
    let globalUnsupported=false;
    for(const ov of p.overrides){
      if(!plainObject(ov)){globalUnsupported=true;unsupportedOverride=true;continue;}
      const cleanOv={};
      let invalidPrice=false;
      for(const [k,v] of Object.entries(ov)){
        if(condKeys.includes(k)){
          cleanOv[k]=k==='min_prompt_tokens'?unwrapJsonNumber(v):v;
        }else if(priceKeys.includes(k)){
          if(v===undefined)continue;
          if(v===null){
            if(k==='prompt'||k==='completion')invalidPrice=true;
            else cleanOv[k]=null; // Explicit null for cache column disables inheritance.
            continue;
          }
          const conv=toPer1M(v);
          if(conv===null)invalidPrice=true;
          else cleanOv[k]=conv;
        }
      }
      overridesRaw.push(cleanOv);
      const minRaw=ov.min_prompt_tokens;
      const minVal=unwrapJsonNumber(minRaw);
      const minSrc=minRaw&&typeof minRaw==='object'&&RAW_DEC in minRaw?minRaw[RAW_DEC]:null;
      const hasValidMin=Number.isSafeInteger(minVal)&&minVal>=0&&(minSrc===null||/^\d+$/.test(minSrc));
      if(hasValidMin)thresholds.push(minVal);
      const hasTime=ov.utc_start!=null||ov.utc_end!=null||ov.utc_days!=null;
      const extensions=Object.keys(ov).filter(k=>!condKeys.includes(k)&&!priceKeys.includes(k));
      if(invalidPrice||hasTime||extensions.length||!hasValidMin){
        unsupportedOverride=true;
        if(!hasValidMin){
          // A new condition with a well-formed price can still supply a last-resort
          // base estimate. Never reinterpret malformed thresholds, prices or schedules.
          if(extensions.length&&!hasTime&&!invalidPrice&&!Object.hasOwn(ov,'min_prompt_tokens')&&
             extensions.every(k=>k.trim()&&simpleCondition(ov[k]))&&priceKeys.some(k=>cleanOv[k]!=null))baseOnly=true;
          else globalUnsupported=true;
        }
        continue;
      }
      const lu=Object.hasOwn(cleanOv,'prompt')?cleanOv.prompt:u;
      const lr=Object.hasOwn(cleanOv,'input_cache_read')?cleanOv.input_cache_read:r;
      const lw=Object.hasOwn(cleanOv,'input_cache_write')?cleanOv.input_cache_write:w;
      const lo=Object.hasOwn(cleanOv,'completion')?cleanOv.completion:o;
      pureLong.push({above:minVal,long:[lu,lr,lw,lo]});
    }
    if(globalUnsupported)return {ok:false,reason:'UNSUPPORTED_OVERRIDE',source:'openrouter',url,matchedId:m.id,overridesUsdPer1M:overridesRaw};
    if(pureLong.length===1&&!unsupportedOverride){
      rule.above=pureLong[0].above;
      rule.long=pureLong[0].long;
    }else if(thresholds.length>=1){
      // Multiple, conditional, or invalid-field long tiers: fail closed above the lowest threshold.
      rule.above=Math.min(...thresholds);
      rule.long=null;
    }
  }
  return {
    ok:true,
    source:'openrouter',
    url,
    matchedId:m.id,
    rule,
    ...(baseOnly?{baseOnly:true}:{}),
    overridesUsdPer1M:overridesRaw.length?overridesRaw:undefined,
    expirationDate:m.expiration_date??null,
    unsupportedOverride
  };
}

function matchOpenRouter(data,modelId){
  const q=modelId.toLowerCase();
  const exact=data.filter(x=>typeof x?.id==='string'&&x.id.toLowerCase()===q);
  if(exact.length===1)return {hit:exact[0]};
  if(exact.length>1)return {error:'AMBIGUOUS'};
  if(q.includes('/'))return {error:'NOT_FOUND',candidates:openRouterCandidates(data,q)};
  const vendor=inferVendor(q);
  const prefixMap={openai:'openai/',anthropic:'anthropic/',gemini:'google/'};
  const prefix=vendor?prefixMap[vendor]:null;
  if(prefix){
    const direct=data.filter(x=>typeof x?.id==='string'&&x.id.toLowerCase()===prefix+q);
    if(direct.length===1)return {hit:direct[0]};
    if(vendor==='anthropic'){
      const dotted=q.replace(/(\d)-(\d)/g,'$1.$2');
      if(dotted!==q){
        const alt=data.filter(x=>typeof x?.id==='string'&&x.id.toLowerCase()===prefix+dotted);
        if(alt.length===1)return {hit:alt[0]};
      }
    }
    // Known primary vendor: never cross-match another provider's suffix.
    return {error:'NOT_FOUND',candidates:openRouterCandidates(data,q)};
  }
  const suffix=data.filter(x=>typeof x?.id==='string'&&x.id.toLowerCase().endsWith('/'+q));
  if(suffix.length===1)return {hit:suffix[0]};
  if(suffix.length>1)return {error:'AMBIGUOUS',candidates:suffix.map(x=>x.id).slice(0,12)};
  return {error:'NOT_FOUND',candidates:openRouterCandidates(data,q)};
}

function openRouterCandidates(data,q){
  const n=s=>s.toLowerCase().replace(/[^a-z0-9]+/g,'');
  const nq=n(q);
  return data.filter(x=>typeof x?.id==='string'&&(x.id.toLowerCase().includes(q)||n(x.id).includes(nq)))
    .map(x=>x.id).slice(0,12);
}

function parseModelsDevRate(v){
  const d=parseExactDecimal(v,{maxFracDigits:MAX_RATE_DECIMALS,shiftExp:0,minPositiveExp:-18});
  return d?decimalToJsonRate(d):null;
}

function parseOptionalModelsDev(obj,key){
  if(!Object.hasOwn(obj,key)||obj[key]===undefined)return {present:false,value:null};
  if(obj[key]===null)return {present:true,explicitNull:true,value:null};
  const r=parseModelsDevRate(obj[key]);
  if(r===null)return {present:true,invalid:true};
  return {present:true,value:r};
}

function parseModelsDevCost(cost,provider,matchedId,url){
  if(!plainObject(cost)||cost.input==null||cost.output==null)
    return {ok:false,reason:'NO_PRICING',source:'models-dev',matchedId:provider+'/'+matchedId,url};
  const u=parseModelsDevRate(cost.input),o=parseModelsDevRate(cost.output);
  if(u===null||o===null)
    return {ok:false,reason:'INVALID_PRICING',source:'models-dev',matchedId:provider+'/'+matchedId,url};
  const rRes=parseOptionalModelsDev(cost,'cache_read');
  const wRes=parseOptionalModelsDev(cost,'cache_write');
  if(rRes.invalid||wRes.invalid)
    return {ok:false,reason:'INVALID_CACHE_PRICING',source:'models-dev',matchedId:provider+'/'+matchedId,url};
  const r=rRes.value,w=wRes.value;
  const rule={rates:[u,r,w,o]};
  const unsupported={ok:false,reason:'UNSUPPORTED_TIERS',source:'models-dev',matchedId:provider+'/'+matchedId,url};
  if(Object.hasOwn(cost,'tiers')&&!Array.isArray(cost.tiers))return unsupported;
  if(cost.tiers?.length){
    // A distinct reasoning price cannot be represented in the single output column.
    if(cost.reasoning!=null&&parseModelsDevRate(cost.reasoning)!==o)return unsupported;
    let above=Infinity;
    for(const t of cost.tiers){
      if(!plainObject(t)||!plainObject(t.tier)||t.tier.type!=='context')return unsupported;
      const raw=t.tier.size,size=unwrapJsonNumber(raw);
      if(!Number.isSafeInteger(size)||size<=0||typeof raw==='object'&&!/^\d+$/.test(raw[RAW_DEC]))return unsupported;
      above=Math.min(above,size);
    }
    rule.above=above;
    rule.long=null;
    const t=cost.tiers[0];
    if(cost.tiers.length===1&&Object.keys(t.tier).every(k=>k==='type'||k==='size')&&
       Object.keys(t).every(k=>['tier','input','output','cache_read','cache_write','reasoning'].includes(k))){
      const lu=parseModelsDevRate(t.input),lo=parseModelsDevRate(t.output);
      const lr=parseOptionalModelsDev(t,'cache_read'),lw=parseOptionalModelsDev(t,'cache_write');
      // The long table must provide its own cache prices. Missing prices only block requests using that column.
      if(lu!==null&&lo!==null&&!lr.invalid&&!lw.invalid&&(t.reasoning==null||parseModelsDevRate(t.reasoning)===lo))
        rule.long=[lu,lr.value,lw.value,lo];
    }
    return {ok:true,source:'models-dev',url,matchedId:provider+'/'+matchedId,rule};
  }
  if(Object.hasOwn(cost,'context_over_200k')&&cost.context_over_200k!==undefined&&cost.context_over_200k!==null){
    rule.above=200000;
    const hi=cost.context_over_200k;
    if(!plainObject(hi)){
      rule.long=null;
    }else{
      const lu=parseModelsDevRate(hi.input),lo=parseModelsDevRate(hi.output);
      const lrRes=parseOptionalModelsDev(hi,'cache_read'),lwRes=parseOptionalModelsDev(hi,'cache_write');
      // Explicit null disables inheritance; only an omitted key inherits the base cache rate.
      const lr=lrRes.present?lrRes.value:r,lw=lwRes.present?lwRes.value:w;
      rule.long=(lu!==null&&lo!==null&&!lrRes.invalid&&!lwRes.invalid)?[lu,lr,lw,lo]:null;
    }
  }
  return {ok:true,source:'models-dev',url,matchedId:provider+'/'+matchedId,rule};
}

function matchModelsDev(catalog,modelId,url){
  if(!plainObject(catalog))return {ok:false,reason:'INVALID_CATALOG',source:'models-dev',url};
  const q=modelId.toLowerCase();
  const slash=q.indexOf('/');
  if(slash>0){
    const prov=q.slice(0,slash),id=q.slice(slash+1);
    const models=catalog[prov]?.models;
    const key=plainObject(models)&&Object.keys(models).find(k=>k.toLowerCase()===id);
    if(key)return parseModelsDevCost(models[key]?.cost,prov,key,url);
    return {ok:false,reason:'NOT_FOUND',source:'models-dev',url};
  }
  const vendor=inferVendor(q);
  const preferred=vendor==='gemini'?'google':vendor;
  if(preferred){
    const models=catalog[preferred]?.models;
    const key=plainObject(models)&&Object.keys(models).find(k=>k.toLowerCase()===q);
    if(key)return parseModelsDevCost(models[key]?.cost,preferred,key,url);
    return {ok:false,reason:'NOT_FOUND',source:'models-dev',url};
  }
  const hits=[];
  for(const [prov,entry] of Object.entries(catalog)){
    const models=entry?.models;
    if(!plainObject(models))continue;
    for(const [k,m] of Object.entries(models)){
      if(k.toLowerCase()===q)hits.push({prov,key:k,res:parseModelsDevCost(m?.cost,prov,k,url)});
    }
  }
  const valid=hits.filter(h=>h.res.ok);
  if(valid.length===1)return valid[0].res;
  if(valid.length>1){
    const sigs=new Set(valid.map(h=>JSON.stringify(h.res.rule)));
    if(sigs.size===1)return valid[0].res;
    return {ok:false,reason:'AMBIGUOUS',source:'models-dev',url,candidates:valid.map(h=>h.prov+'/'+h.key).slice(0,12)};
  }
  return {ok:false,reason:'NOT_FOUND',source:'models-dev',url};
}

export async function lookupPublicApi(modelId,api='openrouter',endpoints=resolveEndpoints(),cache=new Map()){
  const clean=sanitizeModelId(modelId);
  if(api==='openrouter'){
    let body=cache.get(endpoints.openrouter);
    if(body===undefined){
      body=await fetchJson(endpoints.openrouter);
      cache.set(endpoints.openrouter,body);
    }
    const data=Array.isArray(body?.data)?body.data:[];
    const m=matchOpenRouter(data,clean);
    if(!m.hit)return {ok:false,source:'openrouter',url:endpoints.openrouter,reason:m.error,candidates:m.candidates};
    return parseOpenRouterEntry(m.hit,endpoints.openrouter);
  }
  if(api==='models-dev'){
    let body=cache.get(endpoints.modelsDev);
    if(body===undefined){
      body=await fetchJson(endpoints.modelsDev);
      cache.set(endpoints.modelsDev,body);
    }
    return matchModelsDev(body,clean,endpoints.modelsDev);
  }
  throw Error('Unsupported API source: '+api);
}

export async function fetchMissingRates(modelIds,options={}){
  const endpoints=resolveEndpoints(options.endpoints);
  const cache=new Map();
  const apis=options.apis||['openrouter','models-dev'];
  const fetched={},failures=[];
  for(const raw of [...new Set(modelIds)]){
    let clean;
    try{clean=sanitizeModelId(raw);}catch{failures.push({model:raw,reason:'INVALID_MODEL_ID'});continue;}
    let found=null;
    const errors=[];
    for(const api of apis){
      try{
        const res=await lookupPublicApi(clean,api,endpoints,cache);
        if(res.ok){
          if(!res.baseOnly){found=res;break;}
          found??=res;
          continue;
        }
        errors.push(api+':'+res.reason);
      }catch(e){
        errors.push(api+':'+(e.message||'FETCH_ERROR'));
      }
    }
    if(found)fetched[raw]=found;
    else failures.push({model:raw,reasons:errors});
  }
  return {fetched,failures};
}

const help=`Dual-track model price lookup (official vendor .md docs + free public JSON APIs). Node 24+.
node scripts/lookup-price.mjs gemini-helium
node scripts/lookup-price.mjs gpt-6.3-astra --vendor openai --api openrouter
node scripts/lookup-price.mjs claude-sonnet-5-5 --emit-overlay overlay.json
  --vendor NAME        openai | anthropic | gemini | auto (default: auto)
  --api NAME           openrouter | models-dev | both | none (default: openrouter)
  --official-only      query official vendor .md doc only (no public JSON API)
  --api-only           query public JSON API only (skip official .md doc)
  --emit-overlay FILE  write a NEW partial overlay JSON for audit-cost --extra-prices
                       (API-derived entries are marked provisional until verified against official docs)
                       base-only estimates with unresolved conditions cannot be exported
  --pretty / --help    pretty JSON / print this message
Privacy: matches sanitized model IDs locally. Exit 0 if at least one requested track matched, 1 otherwise, 2 invalid args.`;

async function main(){
  const {values:v,positionals}=parseArgs({allowPositionals:true,options:{
    vendor:{type:'string',default:'auto'},
    api:{type:'string',default:'openrouter'},
    'official-only':{type:'boolean'},
    'api-only':{type:'boolean'},
    'emit-overlay':{type:'string'},
    pretty:{type:'boolean'},
    help:{type:'boolean',short:'h'}
  }});
  if(v.help){console.log(help);return;}
  if(!positionals.length)throw Error('Provide one or more model IDs');
  if(v['official-only']&&v['api-only'])throw Error('Choose at most one of --official-only or --api-only');
  if(!['auto','openai','anthropic','gemini'].includes(v.vendor))throw Error('Invalid --vendor');
  if(!['openrouter','models-dev','both','none'].includes(v.api))throw Error('Invalid --api');
  const endpoints=resolveEndpoints();
  const cache=new Map();
  const wantOfficial=!v['api-only'];
  const apis=v['official-only']||v.api==='none'?[]:v.api==='both'?['openrouter','models-dev']:[v.api];
  const results=[];
  const overlayModels={};
  const overlaySources=new Set();
  for(const raw of positionals){
    const model=sanitizeModelId(raw);
    const entry={model};
    if(wantOfficial){
      try{entry.official=await lookupOfficialDoc(model,v.vendor,endpoints,cache);}
      catch(e){entry.official={ok:false,reason:e.message||'FETCH_ERROR'};}
    }
    if(apis.length){
      entry.api={};
      for(const api of apis){
        try{entry.api[api]=await lookupPublicApi(model,api,endpoints,cache);}
        catch(e){entry.api[api]={ok:false,source:api,reason:e.message||'FETCH_ERROR'};}
      }
      const chosen=apis.map(a=>entry.api[a]).find(x=>x?.ok&&!x.baseOnly);
      if(v['emit-overlay']&&!chosen&&apis.some(a=>entry.api[a]?.baseOnly))
        throw Error('Cannot export a base-only estimate with unresolved overrides: '+model);
      if(chosen){
        overlayModels[model.toLowerCase()]=[chosen.rule];
        overlaySources.add(chosen.url);
      }
    }
    entry.ok=Boolean(entry.official?.ok||Object.values(entry.api||{}).some(x=>x?.ok));
    results.push(entry);
  }
  if(v['emit-overlay']){
    if(!Object.keys(overlayModels).length)throw Error('No structured API rates available to write overlay');
    const overlay={
      revision:'provisional-api-'+new Date().toISOString().slice(0,10),
      provisional:true,
      sources:[...overlaySources],
      notes:['Provisional rates fetched from public API. Verify against official vendor pricing.md before formal billing or gate binding.'],
      models:overlayModels
    };
    fs.writeFileSync(path.resolve(v['emit-overlay']),JSON.stringify(overlay,null,2)+'\n',{flag:'wx'});
  }
  const ok=results.every(r=>r.ok);
  console.log(JSON.stringify({ok,results},null,v.pretty?2:0));
  if(!ok)process.exitCode=1;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  main().catch(e=>{console.error('lookup-price: '+e.message+' (see --help)');process.exitCode=2;});
}
