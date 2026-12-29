import type {PanelAiCommand,PanelRecommendation} from '../../../sdk';

const forbidden=new Set(['constructor','prototype','__proto__']);
const plain=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==='object' &&
  (Object.getPrototypeOf(value)===Object.prototype || Object.getPrototypeOf(value)===null);
const title=(value:unknown):value is string=>typeof value==='string' && !!value.trim() &&
  value.length<=200 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(value);
const question=(value:unknown):value is string=>typeof value==='string' && !!value.trim() &&
  value.length<=32000 && !/[\u0000\p{Cs}]/u.test(value);

// Check the structured clone before stringify: silently losing dates, holes, cycles or undefined
// would let the preview disagree with the submitted data. Bound traversal as well as UTF-8 bytes.
function snapshot(input:unknown){
  if(!plain(input))return false;
  let nodes=0,chars=0;
  const seen=new WeakSet<object>();
  function visit(value:unknown,depth:number):boolean{
    if(++nodes>100000 || depth>32)return false;
    if(typeof value==='string')return (chars+=value.length)<=2097152;
    if(value===null || typeof value==='boolean' || typeof value==='number')return value===null ||
      typeof value==='boolean' || Number.isFinite(value);
    if(!(Array.isArray(value) || plain(value)) || seen.has(value))return false;
    seen.add(value);
    const keys=Object.keys(value);
    if(Array.isArray(value) && keys.length!==value.length)return false;
    for(const [index,key] of keys.entries()){
      if((chars+=key.length)>2097152 || forbidden.has(key) || (Array.isArray(value) && key!==String(index)) ||
        !visit((value as Record<string,unknown>)[key],depth+1))return false;
    }
    seen.delete(value);
    return true;
  }
  return visit(input,0) && new TextEncoder().encode(JSON.stringify(input)).length<=2097152;
}

function expand(text:string,limit:number,data?:unknown){
  let result='',offset=0;
  while(offset<text.length){
    const left=text.indexOf('{{',offset);
    const right=text.indexOf('}}',offset);
    if(left<0 && right<0){result+=text.slice(offset);break;}
    if(left<0 || right<left+3)return;
    result+=text.slice(offset,left);
    let value=data;
    for(const part of text.slice(left+2,right).split('.')){
      if(forbidden.has(part) || !/^[a-zA-Z0-9_-]{1,64}$/.test(part))return;
      if(data===undefined)continue;
      if(Array.isArray(value)){
        if(!/^(0|[1-9][0-9]*)$/.test(part) || !Object.hasOwn(value,part))return;
        value=value[Number(part)];
      }else if(plain(value) && Object.hasOwn(value,part))value=value[part];
      else return;
    }
    if(data!==undefined){
      if(!['string','boolean','number'].includes(typeof value))return;
      result+=String(value);
      if(result.length>limit)return;
    }
    offset=right+2;
  }
  return result.length<=limit?result:undefined;
}

export function validRecommendations(items:unknown):items is PanelRecommendation[]{
  if(!Array.isArray(items) || items.length<1 || items.length>20)return false;
  const ids=new Set<string>();
  for(const item of items){
    if(!plain(item) || Object.keys(item).some(k=>!['id','label','prompt','order'].includes(k)))return false;
    const {id,label,prompt,order}=item;
    if(typeof id!=='string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(id) || ids.has(id) ||
      !title(label) || !question(prompt) || expand(label,200)===undefined || expand(prompt,32000)===undefined ||
      (Object.hasOwn(item,'order') && (typeof order!=='number' || !Number.isSafeInteger(order) || Math.abs(order)>1000000)))return false;
    ids.add(id);
  }
  return true;
}

export function resolveRecommendations(items:PanelRecommendation[],context:unknown){
  const result:Array<Pick<PanelRecommendation,'id'|'label'|'prompt'>>=[];
  for(const item of [...items].sort((a,b)=>(a.order??0)-(b.order??0))){
    const label=expand(item.label,200,context);
    const prompt=expand(item.prompt,32000,context);
    if(title(label) && question(prompt))result.push({id:item.id,label,prompt});
    if(result.length===5)break;
  }
  return result;
}

export function validPanelAi(input:unknown):input is PanelAiCommand{
  if(!plain(input))return false;
  const only=(...keys:string[])=>Object.keys(input).every(k=>k==='op'||keys.includes(k));
  switch(input.op){
    case 'clearRecommendations':return only();
    case 'setRecommendations':return only('items','context') && snapshot(input.context) &&
      (!Object.hasOwn(input,'items') || (Array.isArray(input.items) && !input.items.length) || validRecommendations(input.items));
    case 'openConversation':return only('title','prompt','context','mode','send') &&
      title(input.title) && question(input.prompt) && snapshot(input.context) &&
      (!Object.hasOwn(input,'mode') || input.mode==='ask' || input.mode==='agent') &&
      (!Object.hasOwn(input,'send') || typeof input.send==='boolean');
    default:return false;
  }
}
