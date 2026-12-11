import * as jsonc from 'jsonc-parser';
import { schemaCheck } from './local-extraction.mjs';

// The marker is internal; JSON supplied by a provider cannot set it.
export const DIRECT_JSON_POINTERS=Symbol('exact direct JSON evidence pointers');

function decimalKey(raw) {
  const match=/^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/u.exec(raw);
  if(!match)return;
  const [,negative,whole,fraction='',power='0']=match;
  const exponent=Number(power);
  if(!Number.isSafeInteger(exponent)||Math.abs(exponent)>1024)return;
  const significant=(whole+fraction).replace(/^0+/u,'');
  if(!significant)return negative+'0';
  const digits=significant.replace(/0+$/u,'');
  return negative+digits+'e'+(exponent-fraction.length+significant.length-digits.length);
}

export function sameDirectJSONLiteral(quote,value) {
  let parsed;
  try{parsed=JSON.parse(quote);}catch{return false;}
  if(!Object.is(parsed,value))return false;
  if(typeof value!=='number')return value===null||typeof value==='string'||typeof value==='boolean';
  if(!Number.isFinite(value)||Number.isInteger(value)&&!Number.isSafeInteger(value))return false;
  const exact=decimalKey(quote);
  return exact!==undefined&&exact===decimalKey(JSON.stringify(value));
}

const pointer=k=>k.replace(/~/g,'~0').replace(/\//g,'~1');
const types=new Set(['string','boolean','number','integer','null']);
const objKeys=new Set(['type','properties','required','additionalProperties','title','description']);
const leafKeys=new Set(['type','title','description']);
const object = x=>x!==null&&typeof x==='object'&&!Array.isArray(x);

// Shadow projection profile, not a schema dialect or validator.
export function explicitJsonPlan(schema) {
  let budget=64, nested=false;
  function visit(s,depth) {
    if(!object(s)||depth>8||--budget<0)return;
    if(s.type==='object'){
      if(!Object.keys(s).every(k=>objKeys.has(k))||!object(s.properties)||
         (Object.hasOwn(s,'additionalProperties')&&typeof s.additionalProperties!=='boolean')||
         (Object.hasOwn(s,'required')&&(!Array.isArray(s.required)||new Set(s.required).size!==s.required.length||
           s.required.some(k=>typeof k!=='string'||!Object.hasOwn(s.properties,k)))))return;
      const keys=Object.keys(s.properties);
      if(!keys.length)return;
      const children=keys.map(k=>[k,visit(s.properties[k],depth+1)]);
      if(children.some(([,child])=>!child))return;
      if(depth>0)nested=true;
      return {children};
    }
    if(!types.has(s.type)||!Object.keys(s).every(k=>leafKeys.has(k)))return;
    return {accepts:schemaCheck(s)};
  }
  const plan=visit(schema,0);
  return nested&&plan?.children ? plan : undefined;
}

export function projectDirectJSON(body,plan) {
  if(body.length>256*1024) return;
  // Refuse deep input before creating a recursive tree.
  let depth=0;
  const scan=jsonc.createScanner(body,true);
  for(let tok=scan.scan();tok!==jsonc.SyntaxKind.EOF;tok=scan.scan()){
    if(tok===jsonc.SyntaxKind.OpenBraceToken||tok===jsonc.SyntaxKind.OpenBracketToken) {
      if(++depth>64)return;
    }
    if(tok===jsonc.SyntaxKind.CloseBraceToken||tok===jsonc.SyntaxKind.CloseBracketToken)depth--;
  }
  try {JSON.parse(body);} catch{return;}
  const errors=[],root=jsonc.parseTree(body,errors,{disallowComments:true,allowTrailingComma:false});
  if(errors.length||root?.type!=='object')return;
  const evidence=[];
  function walk(node,scope,path){
    if(!node)return undefined;
    if(scope.accepts){
      if(node.type==='object'||node.type==='array'||!scope.accepts(node.value))return undefined;
      const quote=body.slice(node.offset,node.offset+node.length);
      if(quote.length>512)return undefined;
      if(!sameDirectJSONLiteral(quote,node.value))return undefined;
      evidence.push({path,quote,at:node.offset});
      return node.value;
    }
    if(node.type!=='object')return undefined;
    const fields=Object.create(null);
    for(const [key,child] of scope.children) {
      const occurrences=(node.children??[]).filter(p=>p.children?.[0]?.value===key);
      if(occurrences.length!==1)continue;
      const value=walk(occurrences[0].children[1],child,path+'/'+pointer(key));
      if(value!==undefined)fields[key]=value;
    }
    return Object.keys(fields).length?fields:undefined;
  }
  const fields=walk(root,plan,'')??Object.create(null);
  return {json:{fields,evidence,[DIRECT_JSON_POINTERS]:true},matched:evidence.length>0};
}
