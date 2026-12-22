import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {sanitizeModelId,resolveEndpoints,extractGoogleTable,extractOpenAiRow,extractAnthropicRows} from '../scripts/lookup-price.mjs';

const cli=fileURLToPath(new URL('../scripts/lookup-price.mjs',import.meta.url));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lookup-price-test-'));

const fixtures={
  googleMd:`# Gemini API Pricing

## Gemini Helium {#gemini-helium}
Model code: [\`gemini-helium\`](/docs/models/gemini-helium)

Standard
<table><tr><th>Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>$1.50</td></tr><tr><td>Output</td><td>$7.50</td></tr></table>

Batch
<table><tr><td>Batch</td></tr></table>

## Gemini Stub {#gemini-stub}
Standard
<table><tr><th>Tier</th><th>Free Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>Free</td><td>N/A</td></tr></table>

## Gemini CrossHeading {#gemini-cross-heading}
Standard
# Batch pricing
<table><tr><th>Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>$0.50</td></tr></table>

## Gemini AdjacentEmpty {#gemini-adj-empty}
Standard
## Gemini Next {#gemini-next}
Standard
<table><tr><th>Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>$1.00</td></tr></table>

## Gemini UnpaidOnly {#gemini-unpaid-only}
Standard
<table><tr><th>Tier</th><th>Unpaid Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>Free</td><td>N/A</td></tr></table>

## Gemini ColspanTrick {#gemini-colspan-trick}
Standard
<table><tr><th>Tier</th><th>Free Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td colspan="2">Free</td><td>N/A</td></tr></table>

## Gemini MultiSectionAfter {#gemini-multi-after}
Standard
<table><tbody><tr><th>Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>N/A</td></tr></tbody><tbody><tr><th>Tier</th><th>Free Tier</th></tr><tr><td>Input</td><td>Free</td></tr></tbody></table>

## Gemini MultiSectionBefore {#gemini-multi-before}
Standard
<table><tbody><tr><th>Tier</th><th>Free Tier</th></tr><tr><td>Input</td><td>Free</td></tr></tbody><tbody><tr><th>Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>N/A</td></tr></tbody></table>

## Gemini ColspanWithGoodRow {#gemini-colspan-goodrow}
Standard
<table><tr><th>Tier</th><th>Free Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td colspan="2">Free</td><td>N/A</td></tr><tr><td>Output</td><td>Free</td><td>$7.50</td></tr></table>

## Gemini ValidRowspan {#gemini-valid-rowspan}
Standard
<table><tr><th>Tier</th><th>Free Tier</th><th>Paid Tier</th></tr><tr><td rowspan="2">Input</td><td>Free</td><td>$1.50</td></tr><tr><td>Free</td><td>$7.50</td></tr></table>

## Gemini MixedTdThHeaderAfter {#gemini-mixed-header-after}
Standard
<table><tbody><tr><th>Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>N/A</td></tr></tbody><tbody><tr><td></td><th scope="col">Free Tier</th></tr><tr><td>Input</td><td>Free</td></tr></tbody></table>

## Gemini ValidMixedPaidHeader {#gemini-valid-mixed-paid}
Standard
<table><tr><td></td><th scope="col">Paid Tier</th></tr><tr><td>Input</td><td>$1.50</td></tr></table>

## Gemini SparseHole {#gemini-sparse-hole}
Standard
<table><tr><th>Tier</th><th>Free Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>Free</td><td rowspan="2">$7.50</td></tr><tr><td>Output</td></tr></table>

## Gemini OutOfBoundsRowspan {#gemini-oob-rowspan}
Standard
<table><tr><th>Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td rowspan="2">$1.50</td></tr></table>

## Gemini ValidColspanHeader {#gemini-valid-colspan-hdr}
Standard
<table><tr><th scope="colgroup" colspan="2">Usage</th><th scope="col">Paid Tier</th></tr><tr><th scope="row">Input</th><td>per 1M</td><td>$1.50</td></tr></table>

## Gemini ValidEmptyTdColspanHeader {#gemini-valid-empty-colspan}
Standard
<table><tr><td colspan="2"></td><th scope="col">Paid Tier</th></tr><tr><td>Input</td><td>per 1M</td><td>$1.50</td></tr></table>

## Gemini RowScopePaidTrap {#gemini-rowscope-paid-trap}
Standard
<table><tr><th scope="row">Paid Tier</th><th scope="col">Free Tier</th></tr><tr><td>Free</td><td>N/A</td></tr></table>
`,
  googleMdCrlf:`# Gemini API Pricing\r\n\r\n## Gemini Crlf {#gemini-crlf}\r\nStandard\r\n<table><tr><th>Tier</th><th>Paid Tier</th></tr><tr><td>Input</td><td>$2.00</td></tr></table>\r\n`,
  openaiMdBatchHeading:`# Pricing

### Standard pricing data (Batch)

| Model | Input | Cached input | Output |
| --- | --- | --- | --- |
| gpt-fake-std | $1.00 | $0.10 | $5.00 |
`,
  openaiMd:`# Pricing

Long context applies strictly above 272k tokens.

### Standard pricing data

| Model | Input | Cached input | Output |
| --- | --- | --- | --- |
| gpt-6.3-astra | $8.00 | $0.40 | $40.00 |
| gpt-6.2-sol (2026-10) | $2.00 | $0.20 | $12.00 |

| Model | Region | Fee |
| --- | --- | --- |
| gpt-region-fee | US | $5.00 |

| Model | Input/Output |
| --- | --- |
| gpt-merged-col | $5.00 |

| Model | Input cache read | Output |
| --- | --- | --- |
| gpt-cache-only-in | $0.10 | $5.00 |

| Model | Input | Input | Output |
| --- | --- | --- | --- |
| gpt-dup-in-col | $1.00 | $2.00 | $5.00 |

| Model | Input | Input / Output |
| --- | --- | --- |
| gpt-mixed-out-col | $1.00 | $5.00 |

| Model | Input | Output |
| --- | --- | --- |
| gpt-col-shift | $1.00 | $0.10 | $5.00 |

| Model | Input | Output
| --- | --- | ---
| gpt-no-trail-valid | $2.00 | $10.00
| gpt-no-trail-shift | $2.00 | $0.10 | $10.00

| Model | Input | Input | Output
| --- | --- | --- | ---
| gpt-no-trail-dup | $1.00 | $2.00 | $5.00

| Model | Input caching | Output |
| --- | --- | --- |
| gpt-caching-col | $0.10 | $5.00 |

| Model | Input | Output |
| --- | --- | --- |
| gpt-esc-missing-out | $2 \\| $0.10 |

| Model | Input \\| Output |
| --- | --- |
| gpt-esc-mixed-hdr | $2 \\| $10 |

| Model | Input | Output | Notes |
| --- | --- | --- | --- |
| gpt-esc-valid-note | $2.00 | $10.00 | text \\| image |

| Model | Input | Output |
| --- | --- |
| gpt-bad-sep-cols | $2.00 | $10.00 |

## Batch pricing

| Model | Input | Cached input | Output |
| --- | --- | --- | --- |
| gpt-batch-only | $1.00 | $0.10 | $5.00 |
`,
  anthropicMd:`# Pricing

## Model pricing

| Model | Base Input Tokens | 5m Cache Writes | Cache Hits | Output Tokens |
| :--- | :--- | :--- | :--- | :--- |
| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $0.10 / MTok | $10 / MTok |
| Claude Tiered 5 (<= 200K prompts) | $2 / MTok | $2.50 / MTok | $0.10 / MTok | $10 / MTok |
| Claude Tiered 5 (> 200K prompts) | $4 / MTok | $5.00 / MTok | $0.20 / MTok | $20 / MTok |
| Claude Dup 5 (a) | $2 / MTok | $2.50 / MTok | $0.10 / MTok | $10 / MTok |
| Claude Dup 5 (b) | $4 / MTok | $5.00 / MTok | $0.20 / MTok | $20 / MTok |
| Claude DupTier 5 (<= 200K prompts) | $2 / MTok | $2.50 / MTok | $0.10 / MTok | $10 / MTok |
| Claude DupTier 5 (<=200K prompts) | $3 / MTok | $3.50 / MTok | $0.15 / MTok | $15 / MTok |
| Claude Overlap 5 (> 100K prompts) | $3 / MTok | $3.50 / MTok | $0.15 / MTok | $15 / MTok |
| Claude Overlap 5 (> 200K prompts) | $4 / MTok | $5.00 / MTok | $0.20 / MTok | $20 / MTok |

| Model | Storage | Per request |
| :--- | :--- | :--- |
| Claude StorageOnly 5 | $0.10 | $1.00 |

| Model | Base Input Tokens | Base Input Tokens | Output Tokens |
| :--- | :--- | :--- | :--- |
| Claude DupCol 5 | $2 / MTok | $3 / MTok | $10 / MTok |

| Model | Base Input Tokens | Output Tokens |
| :--- | :--- | :--- |
| Claude ColShift 5 | $2 / MTok | $0.10 / MTok | $10 / MTok |

| Model | Base Input Tokens | Output Tokens
| :--- | :--- | :---
| Claude NoTrailValid 5 | $2 / MTok | $10 / MTok
| Claude NoTrailShift 5 | $2 / MTok | $0.10 / MTok | $10 / MTok

| Model | Input caching | Output Tokens |
| :--- | :--- | :--- |
| Claude CachingOnly 5 | $0.10 / MTok | $10 / MTok |

| Model | Base Input Tokens | Output Tokens |
| :--- | :--- | :--- |
| Claude EscMissingOut 5 | $2 \\| $0.10 |

| Model | Input \\| Output |
| :--- | :--- |
| Claude EscMixedHdr 5 | $2 \\| $10 |

| Model | Base Input Tokens | Output Tokens | Notes |
| :--- | :--- | :--- | :--- |
| Claude EscValidNote 5 | $2 / MTok | $10 / MTok | text \\| image |

| Model | Base Input Tokens | Output Tokens |
| :--- | :--- |
| Claude BadSepCols 5 | $2 / MTok | $10 / MTok |
*<sup>1</sup> Prompt caching writes default to 5m TTL.
`,
  openrouter:{
    data:[
      {
        id:'google/gemini-helium',
        pricing:{prompt:'0.0000015',input_cache_read:'0.000000075',completion:'0.0000075'}
      },
      {
        id:'openai/gpt-custom-pro',
        pricing:{
          prompt:'0.000004',
          input_cache_read:'0.0000004',
          completion:'0.00002',
          overrides:[{min_prompt_tokens:272000,prompt:'0.000008',input_cache_read:'0.0000008',completion:'0.00003'}]
        }
      },
      {
        id:'anthropic/claude-sonnet-5.5',
        pricing:{prompt:'0.000002',input_cache_read:'0.0000001',input_cache_write:'0.0000025',completion:'0.00001'}
      },
      {
        id:'vendor/dynamic-model',
        pricing:{prompt:'-1',completion:'-1'}
      },
      {
        id:'vendor/bad-types',
        pricing:{prompt:false,completion:['0.0000015']}
      },
      {
        id:'vendor/bad-override-price',
        pricing:{prompt:'0.000002',completion:'0.00001',overrides:[{min_prompt_tokens:200000,prompt:'N/A',completion:'0.00002'}]}
      },
      {
        id:'vendor/null-override-price',
        pricing:{prompt:'0.000002',input_cache_read:'0.0000002',completion:'0.00001',overrides:[{min_prompt_tokens:200000,prompt:null,completion:''}]}
      },
      {
        id:'vendor/null-cache-override',
        pricing:{prompt:'0.000002',input_cache_read:'0.0000002',completion:'0.00001',overrides:[{min_prompt_tokens:200000,prompt:'0.000004',input_cache_read:null,completion:'0.00002'}]}
      },
      {
        id:'vendor/tiny-price',
        pricing:{prompt:'1e-20',completion:'0.000001'}
      },
      {
        id:'vendor/underflow-400',
        pricing:{prompt:'1e-400',completion:'0.000001'}
      },
      {
        id:'vendor/nonarray-override',
        pricing:{prompt:'0.000002',completion:'0.00001',overrides:'bad'}
      },
      ...Object.entries({
        'new-condition':[{region:'zone-a',prompt:'0.000004'}],
        'new-bounded':[{min_prompt_tokens:200000,region:'zone-a',prompt:'0.000004'}],
        'new-mixed':[{region:'zone-a',prompt:'0.000004'},{min_prompt_tokens:500,prompt:'0.000006'}],
        'null-item':[null],
        'bad-threshold':[{region:'zone-a',min_prompt_tokens:0.5,prompt:'0.000004'}],
        'bad-global-price':[{region:'zone-a',prompt:'-1'}],
        'no-condition':[{prompt:'0.000004'}],
        'no-rate':[{region:'zone-a'}],
        'null-rate':[{region:'zone-a',input_cache_read:null}],
        'null-condition':[{region:null,prompt:'0.000004'}],
        'empty-condition':[{region:[],prompt:'0.000004'}],
        'opaque-condition':[{region:{},prompt:'0.000004'}],
        'global-schedule':[{utc_days:[1],region:'zone-a',prompt:'0.000004'}],
        'bad-mixed':[{region:'zone-a',prompt:'0.000004'},{}]
      }).map(([name,overrides])=>({id:'vendor/'+name,pricing:{prompt:'0.000002',completion:'0.00001',overrides}})),
      {
        id:'othervendor/gpt-cross-vendor',
        pricing:{prompt:'0.000001',completion:'0.000002'}
      },
      {
        id:'vendor/time-override-model',
        pricing:{
          prompt:'0.000001',
          completion:'0.000005',
          overrides:[{min_prompt_tokens:200000,utc_start:'00:00',prompt:'0.000002',completion:'0.00001'}]
        }
      }
    ]
  },
  modelsDev:{
    openai:{
      models:{
        'gpt-only-modelsdev':{
          id:'gpt-only-modelsdev',
          cost:{input:3.5,output:14,cache_read:0.35,context_over_200k:{input:7,output:28,cache_read:0.7}}
        },
        'gpt-bad-long-md':{
          id:'gpt-bad-long-md',
          cost:{input:2,output:10,context_over_200k:'unknown'}
        },
        'gpt-null-cache-md':{
          id:'gpt-null-cache-md',
          cost:{input:2,output:10,cache_read:0.2,context_over_200k:{input:4,output:20,cache_read:null}}
        },
        'gpt-micro-md':{
          id:'gpt-micro-md',
          cost:{input:1e-13,output:1e-13}
        },
        'gpt-overprec-md':{
          id:'gpt-overprec-md',
          cost:{input:1.234567890123456e-13,output:1}
        },
        'gpt-over25-str-md':{
          id:'gpt-over25-str-md',
          cost:{input:'0.1234567890123456789012345',output:1}
        }
      }
    }
  }
};

let server,baseUrl;
await new Promise(resolve=>{
  server=http.createServer((req,res)=>{
    if(req.url==='/google.md'){res.writeHead(200,{'content-type':'text/markdown; charset=utf-8'});res.end(fixtures.googleMd);return;}
    if(req.url==='/google-crlf.md'){res.writeHead(200,{'content-type':'text/markdown; charset=utf-8'});res.end(fixtures.googleMdCrlf);return;}
    if(req.url==='/openai.md'){res.writeHead(200,{'content-type':'text/markdown; charset=utf-8'});res.end(fixtures.openaiMd);return;}
    if(req.url==='/openai-batch.md'){res.writeHead(200,{'content-type':'text/markdown; charset=utf-8'});res.end(fixtures.openaiMdBatchHeading);return;}
    if(req.url==='/anthropic.md'){res.writeHead(200,{'content-type':'text/markdown; charset=utf-8'});res.end(fixtures.anthropicMd);return;}
    if(req.url==='/openrouter.json'){
      res.writeHead(200,{'content-type':'application/json'});
      // Append raw JSON numeric literal 1e-400 (cannot survive JSON.stringify(fixtures.openrouter)) to test lossless JSON parsing.
      const baseJson=JSON.stringify(fixtures.openrouter);
      const injected=baseJson.slice(0,-2)+',{"id":"vendor/raw-json-underflow","pricing":{"prompt":1e-400,"completion":0.000001}}]}';
      res.end(injected);
      return;
    }
    if(req.url==='/modelsdev.json'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(fixtures.modelsDev));return;}
    res.writeHead(404);res.end('not found');
  });
  server.listen(0,'127.0.0.1',()=>{
    baseUrl='http://127.0.0.1:'+server.address().port;
    resolve();
  });
});

after(()=>{
  server.close();
  fs.rmSync(root,{recursive:true,force:true});
});

async function runLookup(args,code=0){
  const env={
    ...process.env,
    PRICE_LOOKUP_GOOGLE_MD_URL:baseUrl+'/google.md',
    PRICE_LOOKUP_OPENAI_MD_URL:baseUrl+'/openai.md',
    PRICE_LOOKUP_ANTHROPIC_MD_URL:baseUrl+'/anthropic.md',
    PRICE_LOOKUP_OPENROUTER_URL:baseUrl+'/openrouter.json',
    PRICE_LOOKUP_MODELS_DEV_URL:baseUrl+'/modelsdev.json'
  };
  const r=await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,...args],{env});
    let stdout='',stderr='';
    child.stdout.on('data',d=>{stdout+=d;});
    child.stderr.on('data',d=>{stderr+=d;});
    child.on('error',reject);
    child.on('close',status=>resolve({status,stdout,stderr}));
  });
  assert.equal(r.status,code,r.stderr+r.stdout);
  return r.stdout?JSON.parse(r.stdout):r.stderr;
}

test('dual-track lookup parses Google, OpenAI, and Anthropic official .md docs plus OpenRouter',async()=>{
  const g=await runLookup(['gemini-helium']);
  assert.equal(g.ok,true);
  assert.equal(g.results[0].official.ok,true);
  assert.match(g.results[0].official.excerpt,/Paid Tier/);
  assert.deepEqual(g.results[0].api.openrouter.rule,{rates:[1.5,0.075,null,7.5]});

  const o=await runLookup(['gpt-6.3-astra','--official-only']);
  assert.equal(o.ok,true);
  assert.match(o.results[0].official.excerpt,/Long context/);
  assert.match(o.results[0].official.excerpt,/\$8\.00/);
  assert.equal(o.results[0].api,undefined);

  const a=await runLookup(['claude-sonnet-5-5']);
  assert.equal(a.ok,true);
  assert.match(a.results[0].official.excerpt,/Claude Sonnet 5\.5/);
  assert.deepEqual(a.results[0].api.openrouter.rule,{rates:[2,0.1,2.5,10]});
});

test('Google excerpts require independent Paid Tier evidence for every Standard table and section',()=>{
  const check=content=>extractGoogleTable('## Probe {#gemini-probe}\nStandard\n'+content,'gemini-probe');
  const head='<tr><th>Type</th><th>Free Tier</th><th>Paid Tier</th></tr>';
  const row=price=>'<tr><td>Input</td><td>Free</td><td>'+price+'</td></tr>';
  const title=(tag,text,span=3)=>'<tr><'+tag+' colspan="'+span+'">'+text+'</'+tag+'></tr>';
  const pair='<tr><th>Type</th><th>Paid Tier</th></tr><tr><td>Audio</td><td>$7</td></tr>';
  const table=body=>'<table>'+body+'</table>';
  const first=table(head+title('th','Text')+row('$2')+title('td','Images and video')+row('$4'));
  const second=table(pair);
  for(const separator of ['\nBatch\n','\n#### Priority pricing\n','\n### Other pricing\n','\n## Other model\n',
    '\n### Text Batch pricing\n','\n### Text output (Priority)\n','\n#### Other model\n']){
    const r=check('### Text\n'+first+'\n###  Audio and video\n'+second+separator+table(head+row('$99')));
    assert.equal(r.ok,true);
    for(const s of ['$2','$4','$7','Audio and video'])assert(r.excerpt.includes(s));
    assert(!r.excerpt.includes('$99'));
  }
  assert.equal(check(table(head+row('$2')+pair)).ok,true);
  for(const bad of [
    first+table(head+row('N/A')),table(head+row('N/A'))+second,
    table(head+row('N/A')+pair),table(pair+head+row('N/A')),first+'<table>'+pair,
    table(head+title('td','Free')+row('$2')),table(head+title('td','$2')+row('$2')),
    table(head+title('td','Audio',2)+row('$2')),table(head+title('th','Paid Tier')+row('$2')),
    table(head+title('th','Free Tier')+row('Free')),table(head+title('th','Text')),
    table(head+'<tr><td>Text</td><td colspan="2">Free</td></tr>'+row('$1')),
    table(head+'<tr><td rowspan="2">Input</td><td>Free</td><td>$2</td></tr>'+title('th','Audio',2))
  ])assert.equal(check(bad).reason,'INCOMPLETE_STANDARD_TABLE',bad);
});

test('text pricing requires unique non-cache columns with actual text rates in multimodal tables',()=>{
  for(const [extract,heading,model] of [[extractOpenAiRow,'### Standard pricing data','gpt-probe'],
    [extractAnthropicRows,'## Model pricing','claude-probe']]){
    const check=(header,prices)=>extract([heading,'| Model | '+header+' |',
      '| --- |'+ ' --- |'.repeat(header.split('|').length),'| '+model+' | '+prices+' |'].join('\n'),model);
    const mixed='Audio Input | Input (Text) | Cached Input | Image input | Text output | Audio Output';
    const ok=check(mixed,'$8 | $2 | $1 | $4 | $7 | $9');
    assert.equal(ok.ok,true);
    assert(ok.excerpt.includes(mixed));
    assert.equal(check('Base Input Tokens | Voice Input | Output Tokens','$2 | $3 | $4').ok,true);
    assert.equal(check(mixed,'$8 | N/A | $1 | $4 | $7 | $9').ok,false);
    assert.equal(check(mixed,'$8 | $2 | $1 | $4 | N/A | $9').ok,false);
    for(const header of ['Audio Input | Cached Input | Output','Text Input | Video Input | Speech Output',
      'Text Input | Text Input | Output','Text Input | Output | Text Output','Audio Input | Input / Output | Output'])
      assert.equal(check(header,'$1 | $2 | $3').ok,false,header);
  }
});

test('OpenRouter overrides, dynamic pricing rejection, models.dev fallback, and --emit-overlay',async()=>{
  const r=await runLookup(['gpt-custom-pro','gpt-only-modelsdev','--api-only','--api','both']);
  assert.equal(r.ok,true);
  assert.deepEqual(r.results[0].api.openrouter.rule,{rates:[4,0.4,null,20],above:272000,long:[8,0.8,null,30]});
  assert.deepEqual(r.results[1].api['models-dev'].rule,{rates:[3.5,0.35,null,14],above:200000,long:[7,0.7,null,28]});

  const dyn=await runLookup(['vendor/dynamic-model','--api-only'],1);
  assert.equal(dyn.ok,false);
  assert.equal(dyn.results[0].api.openrouter.reason,'DYNAMIC_OR_INVALID_PRICING');

  // P1-07, P1-R4, P1-08 & P2-R1: malformed API types/null overrides/tiny underflow, cross-vendor block, and strict markdown sections.
  assert.equal((await runLookup(['vendor/bad-types','--api-only'],1)).results[0].api.openrouter.reason,'DYNAMIC_OR_INVALID_PRICING');
  assert.equal((await runLookup(['vendor/tiny-price','--api-only'],1)).results[0].api.openrouter.reason,'DYNAMIC_OR_INVALID_PRICING');
  const badOv=await runLookup(['vendor/bad-override-price','--api-only']);
  assert.equal(badOv.results[0].api.openrouter.rule.above,200000);
  assert.equal(badOv.results[0].api.openrouter.rule.long,null);
  const nullOv=await runLookup(['vendor/null-override-price','--api-only']);
  assert.equal(nullOv.results[0].api.openrouter.rule.above,200000);
  assert.equal(nullOv.results[0].api.openrouter.rule.long,null);
  const nullCacheOv=await runLookup(['vendor/null-cache-override','--api-only']);
  assert.deepEqual(nullCacheOv.results[0].api.openrouter.rule,{rates:[2,0.2,null,10],above:200000,long:[4,null,null,20]});
  assert.equal((await runLookup(['vendor/nonarray-override','--api-only'],1)).results[0].api.openrouter.reason,'UNSUPPORTED_OVERRIDE');
  const badMdLong=await runLookup(['gpt-bad-long-md','--api-only','--api','models-dev']);
  assert.equal(badMdLong.results[0].api['models-dev'].rule.above,200000);
  assert.equal(badMdLong.results[0].api['models-dev'].rule.long,null);
  const nullCacheMd=await runLookup(['gpt-null-cache-md','--api-only','--api','models-dev']);
  assert.deepEqual(nullCacheMd.results[0].api['models-dev'].rule,{rates:[2,0.2,null,10],above:200000,long:[4,null,null,20]});
  assert.equal((await runLookup(['gpt-cross-vendor','--api-only'],1)).results[0].api.openrouter.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gpt-batch-only','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gpt-region-fee','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['claude-tiered-5','--official-only'])).results[0].official.ok,true);
  assert.equal((await runLookup(['claude-dup-5','--official-only'],1)).results[0].official.reason,'AMBIGUOUS');
  assert.equal((await runLookup(['gemini-stub','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  assert.equal((await runLookup(['gemini-cross-heading','--official-only'],1)).results[0].official.reason,'NO_STANDARD_TABLE');
  // P2-T1 & P2-T2: adjacent headings, CRLF, exact OpenAI heading, Anthropic disjoint tiers, and string underflow / tiny rates.
  assert.equal((await runLookup(['gemini-adj-empty','--official-only'],1)).results[0].official.reason,'NO_STANDARD_TABLE');
  assert.equal((await runLookup(['gemini-next','--official-only'])).results[0].official.ok,true);
  assert.equal((await runLookup(['claude-duptier-5','--official-only'],1)).results[0].official.reason,'AMBIGUOUS');
  assert.equal((await runLookup(['claude-overlap-5','--official-only'],1)).results[0].official.reason,'AMBIGUOUS');
  assert.equal((await runLookup(['vendor/underflow-400','--api-only'],1)).results[0].api.openrouter.reason,'DYNAMIC_OR_INVALID_PRICING');
  const microMd=await runLookup(['gpt-micro-md','--api-only','--api','models-dev']);
  assert.equal(microMd.results[0].api['models-dev'].rule.rates[0],1e-13);
  assert.equal((await runLookup(['gpt-overprec-md','--api-only','--api','models-dev'],1)).results[0].api['models-dev'].reason,'INVALID_PRICING');
  // P0-Q1 & P2-Q2: raw JSON 1e-400, 25-decimal string in models.dev, multi-table Anthropic header, Gemini Unpaid Tier, OpenAI merged Input/Output col.
  assert.equal((await runLookup(['vendor/raw-json-underflow','--api-only'],1)).results[0].api.openrouter.reason,'DYNAMIC_OR_INVALID_PRICING');
  assert.equal((await runLookup(['gpt-over25-str-md','--api-only','--api','models-dev'],1)).results[0].api['models-dev'].reason,'INVALID_PRICING');
  assert.equal((await runLookup(['claude-storageonly-5','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gemini-unpaid-only','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  assert.equal((await runLookup(['gpt-merged-col','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  // P2-02: cache-only input col, duplicate input cols, mixed Input/Output col, shifted row column count, and Gemini colspan trick.
  assert.equal((await runLookup(['gpt-cache-only-in','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gpt-dup-in-col','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gpt-mixed-out-col','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gpt-col-shift','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['claude-dupcol-5','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['claude-colshift-5','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gemini-colspan-trick','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  // Round 6 P2-01 & P2-02: optional trailing pipes, caching column exclusion, and Gemini header-section + full-table grid validation.
  assert.equal((await runLookup(['gpt-no-trail-valid','--official-only'])).results[0].official.ok,true);
  assert.equal((await runLookup(['gpt-no-trail-shift','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gpt-no-trail-dup','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gpt-caching-col','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['claude-notrailvalid-5','--official-only'])).results[0].official.ok,true);
  assert.equal((await runLookup(['claude-notrailshift-5','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['claude-cachingonly-5','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gemini-multi-after','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  assert.equal((await runLookup(['gemini-multi-before','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  assert.equal((await runLookup(['gemini-colspan-goodrow','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  assert.equal((await runLookup(['gemini-valid-rowspan','--official-only'])).results[0].official.ok,true);
  // Round 7 P2-01 & P2-02: escaped pipes in Markdown, separator column count check, mixed td/th scope="col" headers, sparse holes, and OOB rowspan.
  assert.equal((await runLookup(['gpt-esc-missing-out','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gpt-esc-mixed-hdr','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gpt-esc-valid-note','--official-only'])).results[0].official.ok,true);
  assert.equal((await runLookup(['gpt-bad-sep-cols','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['claude-escmissingout-5','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['claude-escmixedhdr-5','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['claude-escvalidnote-5','--official-only'])).results[0].official.ok,true);
  assert.equal((await runLookup(['claude-badsepcols-5','--official-only'],1)).results[0].official.reason,'NOT_FOUND');
  assert.equal((await runLookup(['gemini-mixed-header-after','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  assert.equal((await runLookup(['gemini-valid-mixed-paid','--official-only'])).results[0].official.ok,true);
  assert.equal((await runLookup(['gemini-sparse-hole','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  assert.equal((await runLookup(['gemini-oob-rowspan','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  // Round 8 P2-02: valid non-paid colspan headers allowed; row-scoped Paid Tier header rejected.
  assert.equal((await runLookup(['gemini-valid-colspan-hdr','--official-only'])).results[0].official.ok,true);
  assert.equal((await runLookup(['gemini-valid-empty-colspan','--official-only'])).results[0].official.ok,true);
  assert.equal((await runLookup(['gemini-rowscope-paid-trap','--official-only'],1)).results[0].official.reason,'INCOMPLETE_STANDARD_TABLE');
  const crlfRes=await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,'gemini-crlf','--official-only'],{env:{...process.env,PRICE_LOOKUP_GOOGLE_MD_URL:baseUrl+'/google-crlf.md'}});
    let out='',err='';child.stdout.on('data',d=>{out+=d;});child.stderr.on('data',d=>{err+=d;});
    child.on('error',reject);child.on('close',status=>resolve({status,out,err}));
  });
  assert.equal(crlfRes.status,0,crlfRes.err);
  assert.equal(JSON.parse(crlfRes.out).results[0].official.ok,true);
  const batchHeadRes=await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,'gpt-fake-std','--official-only'],{env:{...process.env,PRICE_LOOKUP_OPENAI_MD_URL:baseUrl+'/openai-batch.md'}});
    let out='',err='';child.stdout.on('data',d=>{out+=d;});child.stderr.on('data',d=>{err+=d;});
    child.on('error',reject);child.on('close',status=>resolve({status,out,err}));
  });
  assert.equal(batchHeadRes.status,1,batchHeadRes.err);
  assert.equal(JSON.parse(batchHeadRes.out).results[0].official.reason,'NO_STANDARD_SECTION');

  const tod=await runLookup(['vendor/time-override-model','--api-only']);
  assert.equal(tod.results[0].api.openrouter.rule.above,200000);
  assert.equal(tod.results[0].api.openrouter.rule.long,null);

  const overlay=path.join(root,'overlay.json');
  await runLookup(['gpt-custom-pro','--api-only','--emit-overlay',overlay]);
  const written=JSON.parse(fs.readFileSync(overlay,'utf8'));
  assert.equal(written.provisional,true);
  assert.deepEqual(written.models['gpt-custom-pro'],[{rates:[4,0.4,null,20],above:272000,long:[8,0.8,null,30]}]);
  // Exclusive create prevents clobbering existing files.
  assert.match(await runLookup(['gpt-custom-pro','--api-only','--emit-overlay',overlay],2),/EEXIST/);
});

test('unbounded OpenRouter extensions yield marked base estimates without permitting malformed rules or export',async()=>{
  const lookup=await runLookup(['vendor/new-condition','vendor/new-bounded','vendor/new-mixed','--api-only']);
  const [global,bounded,mixed]=lookup.results.map(r=>r.api.openrouter);
  assert.deepEqual(global.rule,{rates:[2,null,null,10]});
  assert.equal(global.baseOnly,true);
  assert.equal(global.unsupportedOverride,true);
  assert.deepEqual(global.overridesUsdPer1M,[{prompt:4}]);
  assert.equal(bounded.baseOnly,undefined);
  assert.equal(bounded.unsupportedOverride,true);
  assert.deepEqual(bounded.rule,{rates:[2,null,null,10],above:200000,long:null});
  assert.equal(mixed.baseOnly,true);
  assert.deepEqual(mixed.rule,{rates:[2,null,null,10],above:500,long:null});
  const invalid=['null-item','bad-threshold','bad-global-price','no-condition','no-rate','null-rate','null-condition',
    'empty-condition','opaque-condition','global-schedule','bad-mixed'];
  const bad=await runLookup([...invalid.map(m=>'vendor/'+m),'--api-only'],1);
  for(const r of bad.results)assert.equal(r.api.openrouter.reason,'UNSUPPORTED_OVERRIDE',r.model);
  const file=path.join(root,'base-only.json');
  assert.match(await runLookup(['gpt-custom-pro','vendor/new-condition','--api-only','--emit-overlay',file],2),/base-only/);
  assert.equal(fs.existsSync(file),false);
});

test('sanitizeModelId and endpoint URL validator reject malformed IDs and non-HTTPS remote URLs',()=>{
  assert.equal(sanitizeModelId('models/gemini-helium'),'gemini-helium');
  for(const bad of ['','../etc','bad model','a//b','x?secret=1'])assert.throws(()=>sanitizeModelId(bad));
  assert.throws(()=>resolveEndpoints({openrouter:'http://example.com/models.json'}),/non-HTTPS/);
  assert.equal(resolveEndpoints({openrouter:'http://127.0.0.1:9999/m.json'}).openrouter,'http://127.0.0.1:9999/m.json');
});
