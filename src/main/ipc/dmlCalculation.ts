import type {Dialect} from './dmlStatement';

export type DmlCalculation={op:'ABS'}|{op:'+'|'-'|'*'|'COALESCE';value:string;bound:boolean};
type Exact={units:bigint;scale:number};
const ten=(scale:number)=>10n**BigInt(scale);
const magnitude=(n:bigint)=>n<0n?-n:n;
const unsupported='计算预览只支持整数列，以及 MySQL 和 PostgreSQL 指定精度的定点数列。';
const invalid='无法无损核对样本或数值参数，请检查存储类型和精度。';
const overflow='拟写值超出目标列范围，已停止预览。';

function exact(text:string):Exact {
  if(typeof text!=='string' || text.length>64 || !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(text))throw Error(invalid);
  const [whole,fraction='']=text.split('.');
  return {units:BigInt(whole+fraction),scale:fraction.length};
}
function rescale(n:Exact,scale:number):bigint {
  if(n.scale<=scale)return n.units*ten(scale-n.scale);
  // Assignment to a declared NUMERIC / DECIMAL rounds ties away from zero.
  const divisor=ten(n.scale-scale);
  const units=(magnitude(n.units)+divisor/2n)/divisor;
  return n.units<0n?-units:units;
}
function display(n:bigint,scale:number) {
  if(!scale)return String(n);
  const raw=magnitude(n).toString().padStart(scale+1,'0');
  return (n<0n?'-':'')+raw.slice(0,-scale)+'.'+raw.slice(-scale);
}
const bits:Record<string,number>={tinyint:8,smallint:16,int2:16,mediumint:24,int:32,integer:32,int4:32,bigint:64,int8:64};

function limits(engine:Dialect,type:string) {
  const label=type.trim().toLowerCase();
  const decimal=/^(?:decimal|numeric)\((\d+),\s*(\d+)\)( unsigned)?$/.exec(label);
  if(decimal && engine!=='sqlite') {
    const p=Number(decimal[1]),scale=Number(decimal[2]);
    if(p<1 || p>30 || scale>p || scale>12 || (decimal[3] && engine!=='mysql'))throw Error(unsupported);
    const max=ten(p)-1n;
    return {scale,min:decimal[3]?0n:-max,max,integer:false};
  }
  const match=/^(tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8)(?:\(\d+\))?( unsigned)?$/.exec(label);
  if(!match || (match[2] && engine!=='mysql'))throw Error(unsupported);
  const unsigned=!!match[2],width=engine==='sqlite'?64:bits[match[1]];
  const base=1n<<BigInt(unsigned?width:width-1);
  return {scale:0,min:unsigned?0n:-base,max:base-1n,integer:true};
}

/** Compute from the original full scalar. Never send assignments or invoke user SQL. */
export function calculateColumn(engine:Dialect,type:string,expression:DmlCalculation) {
  const {scale,min,max,integer}=limits(engine,type);
  const operand=expression.op==='ABS'?undefined:exact(expression.value);
  const bound=expression.op!=='ABS' && expression.bound;
  if(operand && ((integer && operand.scale) || operand.scale>12 || magnitude(operand.units)>=ten(30)))throw Error(invalid);
  if(bound && (!integer || !operand || magnitude(operand.units)>BigInt(Number.MAX_SAFE_INTEGER)))
    throw Error('计算参数仅接受安全整数，用于定点数计算时请直接写出数值常量。');
  const validated=(value:bigint)=>{
    if(value<min || value>max)throw Error(overflow);
    if(bound && magnitude(value)>BigInt(Number.MAX_SAFE_INTEGER))throw Error(invalid);
    return value;
  };
  return (old:string|null):string|null=>{
    if(old===null) {
      if(expression.op!=='COALESCE')return null;
      return display(validated(rescale(operand!,scale)),scale);
    }
    const value=exact(old);
    if(value.scale>scale)throw Error(invalid);
    const current=validated(rescale(value,scale));
    if(expression.op==='COALESCE')return display(current,scale);
    if(expression.op==='ABS')return display(validated(magnitude(current)),scale);
    const rhs=operand!;
    const exactResult:Exact=expression.op==='*'
      ? {units:current*rhs.units,scale:scale+rhs.scale}
      : {units:current*ten(rhs.scale)+(expression.op==='+'?1n:-1n)*rhs.units*ten(scale),scale:scale+rhs.scale};
    return display(validated(rescale(exactResult,scale)),scale);
  };
}
