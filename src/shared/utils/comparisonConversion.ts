import {canPairColumns, type ComparisonColumn, type ComparisonConversion, type ComparisonEngine,
  type ComparisonMapping} from '../types/rowComparison';
import {ComparisonError,rowId} from './comparisonRows';
import {temporalConverter} from './comparisonTemporal';

type Integer = {family:'integer'; bits:number; unsigned:boolean};
type Text = {family:'text'; characters?:number; bytes?:number};
type Decimal = {family:'decimal'; precision:number; scale:number; unsigned:boolean};
type Declaration = Integer | Text | Decimal;
type Value = string | number | null;
const reject=(detail:string):never=>{ throw new ComparisonError('无法无损转换，'+detail+'。'); };
const invalid='请重新核对字段映射和两端声明类型';
const utf8=new TextEncoder();

// Accept only complete type declarations emitted by the corresponding adapters.
// SQLite integer names all have the same storage width, regardless of their spelling.
function declaration(engine:ComparisonEngine,type:string):Declaration|undefined {
  const name=type.trim().toLowerCase();
  if (engine==='sqlite' && /^(?:tinyint|smallint|mediumint|int|integer|bigint|int2|int8)$/.test(name))
    return {family:'integer',bits:64,unsigned:false};
  if (engine==='mysql') {
    const integer=/^(tinyint|smallint|mediumint|int|integer|bigint)( unsigned)?$/.exec(name);
    if (integer) {
      const widths:Record<string,number>={tinyint:8,smallint:16,mediumint:24,int:32,integer:32,bigint:64};
      return {family:'integer',bits:widths[integer[1]],unsigned:!!integer[2]};
    }
    const bytes:Record<string,number>={tinytext:255,text:65535,mediumtext:16777215,longtext:4294967295};
    if (Object.hasOwn(bytes,name)) return {family:'text',bytes:bytes[name]};
  }
  if (engine==='postgresql') {
    const widths:Record<string,number>={int2:16,smallint:16,int:32,int4:32,integer:32,int8:64,bigint:64};
    if (Object.hasOwn(widths,name)) return {family:'integer',bits:widths[name],unsigned:false};
  }
  if (engine!=='mysql' && (name==='text' || name==='varchar' || name==='character varying')) return {family:'text'};
  const varying=/^(?:varchar|character varying)\(([1-9]\d{0,7})\)$/.exec(name);
  if (varying && Number(varying[1])<=(engine==='mysql'?65535:10485760))
    return {family:'text',characters:Number(varying[1])};
  if (engine==='sqlite') return;
  const decimal=/^(?:numeric|decimal)\(([1-9]\d{0,3}),(0|[1-9]\d{0,3})\)( unsigned)?$/.exec(name);
  if (decimal) {
    const precision=Number(decimal[1]),scale=Number(decimal[2]),unsigned=!!decimal[3];
    if (scale<=precision && (engine==='mysql'?precision<=65 && scale<=30:precision<=1000 && !unsigned))
      return {family:'decimal',precision,scale,unsigned};
  }
}

export function isKeyConversion(spec:ComparisonConversion) {
  return ['integer','text','integerToText','textToInteger'].includes(spec.kind);
}

export function conversionFor(engine:ComparisonEngine,left:ComparisonColumn,right:ComparisonColumn):ComparisonConversion|undefined {
  if (!['mysql','postgresql','sqlite'].includes(engine) || left.primaryKey!==right.primaryKey || canPairColumns(left,right)) return;
  const spec=conversionSpec(engine,engine,left.type,right.type);
  return left.primaryKey && spec && !isKeyConversion(spec) ? undefined : spec;
}

function conversionSpec(origin:ComparisonEngine,engine:ComparisonEngine,from:string,to:string):ComparisonConversion|undefined {
  if (temporalConverter(origin,from,to,engine)) return {engine,from,to,kind:'temporal'};
  const a=declaration(origin,from),b=declaration(engine,to);
  if (!a || !b || (a.family!==b.family && (a.family==='decimal' || b.family==='decimal'))) return;
  const kind=a.family===b.family ? a.family : a.family==='integer'?'integerToText':'textToInteger';
  return {engine,from,to,kind};
}

export function sameConversion(a?:ComparisonConversion,b?:ComparisonConversion) {
  if (a===undefined || b===undefined) return a===b;
  const valid=(v:ComparisonConversion)=>!!v && typeof v==='object' && !Array.isArray(v) &&
    Object.keys(v).length===4 && ['engine','from','to','kind'].every(k=>Object.hasOwn(v,k));
  return valid(a) && valid(b) && a.engine===b.engine && a.from===b.from && a.to===b.to && a.kind===b.kind;
}

function asText(value:unknown,type:Text) {
  if (typeof value!=='string' || /[\0\ufffd\ud800-\udfff]/u.test(value))
    return reject('文本类型或字符不可靠');
  if (type.characters!==undefined && value.length>type.characters) {
    let count=0;
    for (const _ of value) if (++count>type.characters) return reject('文本超过声明长度，不能截断');
  }
  if (type.bytes!==undefined && utf8.encode(value).length>type.bytes) return reject('文本超过字节容量，不能截断');
  return value;
}

function asInteger(value:unknown,type:Integer,engine:ComparisonEngine,text=false):number|string {
  if (typeof value==='number') {
    if (!Number.isSafeInteger(value) || Object.is(value,-0)) return reject('整数的实际类型或精度不可靠');
  } else if ((text || (type.bits===64 && engine!=='sqlite')) && typeof value==='string') {
    if (!/^(?:0|-?[1-9]\d{0,19})$/.test(value)) return reject('整数文本不能带前导零、正号、空格或小数');
  } else return reject('整数的实际类型或精度不可靠');
  const n=BigInt(value), bound=1n<<BigInt(type.bits-(type.unsigned?0:1));
  if (n<(type.unsigned?0n:-bound) || n>=bound) return reject('整数超出声明范围');
  if (Number.isSafeInteger(Number(n))) return Number(n);
  if (engine==='sqlite') return reject('SQLite 整数超出安全精度');
  return String(n);
}

function asDecimal(value:unknown,from:Decimal,to:Decimal) {
  if (typeof value!=='string' || value.length>from.precision+3) return reject('定点数的实际类型或精度不可靠');
  const match=/^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  if (!match) return reject('定点数格式无效');
  const [,sign,whole,fraction='']=match;
  if (fraction.length!==from.scale || (sign && (from.unsigned || to.unsigned || !/[1-9]/.test(value))))
    return reject('定点数的符号或小数位数与列定义不符');
  if (whole!=='0' && whole.length>Math.min(from.precision-from.scale,to.precision-to.scale))
    return reject('定点数超过整数位数限制');
  if (/[1-9]/.test(fraction.slice(to.scale))) return reject('定点数需要舍入，无法保留原值');
  return sign+whole+(to.scale?'.'+fraction.slice(0,to.scale).padEnd(to.scale,'0'):'');
}

// Compiled once per field per operation. Rows in the encrypted spool remain in
// their original types, for before-image checks and export of the actual values.
export function compileConversion(spec:ComparisonConversion) {
  const {engine,from,to}=spec;
  const column=(type:string)=>({type,name:'',primaryKey:false});
  if (typeof from!=='string' || typeof to!=='string' ||
      !sameConversion(conversionFor(engine,column(from),column(to)),spec)) return reject(invalid);
  return compile(engine,spec);
}

// Transfers derive this rule from both live declarations. Identical labels can
// have different capacities across engines, in particular SQLite INT and TEXT.
export function transferRule(origin:ComparisonEngine,engine:ComparisonEngine,from:string,to:string) {
  const column=(type:string)=>({type,name:'',primaryKey:false});
  if (origin===engine && canPairColumns(column(from),column(to))) return;
  const spec=conversionSpec(origin,engine,from,to);
  if (!spec) return reject('两端声明类型之间没有可核对的转换规则');
  return {spec,convert:compile(origin,spec).left};
}

function compile(origin:ComparisonEngine,spec:ComparisonConversion) {
  const {engine,from,to}=spec;
  if (spec.kind==='temporal') {
    const write=temporalConverter(origin,from,to,engine)!,read=temporalConverter(engine,to,to)!;
    return {left:(v:unknown)=>v===null?null:write(v),right:(v:unknown)=>v===null?null:read(v)};
  }
  const a=declaration(origin,from)!, b=declaration(engine,to)!;
  function convert(source:Declaration,inputEngine:ComparisonEngine,value:unknown):Value {
    if (value===null) return null;
    if (source.family==='decimal' && b.family==='decimal') return asDecimal(value,source,b);
    if (source.family==='decimal' || b.family==='decimal') return reject(invalid);
    const input=source.family==='text'?asText(value,source):asInteger(value,source,inputEngine);
    return b.family==='text'?asText(String(input),b):asInteger(input,b,engine,true);
  }
  return {left:(value:unknown)=>convert(a,origin,value),right:(value:unknown)=>convert(b,engine,value)};
}

export function conversionValue(spec:ComparisonConversion,value:unknown) {
  return compileConversion(spec).left(value);
}

export function mappedConversions(mapping:ComparisonMapping) {
  const conversions=new Map<string,ReturnType<typeof compileConversion>>();
  if (mapping.kind!=='names') for (const {left,conversion} of mapping.pairs)
    if (conversion) conversions.set(left,compileConversion(conversion));
  return conversions;
}

// Both sides must be representable in both declarations, including keys that
// exist on only one side. Keep the original typed keys in the spool and reports.
function keyRule(spec:ComparisonConversion) {
  if (!isKeyConversion(spec)) return reject('匹配键仅支持可逆的整数和文本转换');
  const forward=compileConversion(spec);
  const inverse=transferRule(spec.engine,spec.engine,spec.to,spec.from)!;
  const check=(raw:unknown,back:unknown)=>{
    if (raw==null || (typeof raw==='string' && !raw.trim()) || String(raw)!==String(back))
      return reject('匹配键为空或不能还原原值');
  };
  return {
    inverse:inverse.spec,
    left(raw:unknown) {
      const value=forward.left(raw);
      check(raw,inverse.convert(value));
      return value;
    },
    reverse(raw:unknown) {
      const value=inverse.convert(raw);
      check(raw,forward.left(value));
      return value;
    },
    right:forward.right,
  };
}

export function comparisonKeyCodec(mapping:ComparisonMapping,keys:string[]) {
  const rules=new Map<string,ReturnType<typeof keyRule>>();
  if (mapping.kind!=='names') for (const {left,conversion} of mapping.pairs)
    if (conversion && keys.includes(left)) rules.set(left,keyRule(conversion));
  type Row=Record<string,unknown>;
  return {
    rules,
    id(row:Row,side:'left'|'right',names=keys,validate?:(name:string,value:unknown)=>void) {
      if (!rules.size) return rowId(row,names);
      const values=keys.map((key,i)=>{
        const raw=row[names[i]],rule=rules.get(key);
        if (!Object.hasOwn(row,names[i])) return reject(invalid);
        if (!rule) return [key,raw];
        try {
          const opposite=side==='left'?rule.left(raw):rule.reverse(raw);
          validate?.(key,opposite);
          return [key,side==='left'?opposite:rule.right(raw)];
        } catch (error) {
          if (!(error instanceof ComparisonError)) throw error;
          throw new ComparisonError((side==='left'?'左方':'右方')+'匹配列「'+names[i]+'」'+error.message);
        }
      });
      return rowId(Object.fromEntries(values),keys);
    },
    // Input uses the public left-hand labels, even for a right-only row.
    opposite(key:Row,side:'left'|'right',targetNames=keys) {
      return Object.fromEntries(keys.map((name,i)=>{
        const rule=rules.get(name);
        return [targetNames[i],rule?(side==='left'?rule.left(key[name]):rule.reverse(key[name])):key[name]];
      }));
    },
  };
}
