import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {CreateDefinition,CreateResult,SqlSchemaCreate} from '../../../sdk/adapter';
import type {DeploymentStep,SchemaPair} from '../../shared/types/schemaDeployment';
import type {TransferTable} from '../../shared/types/transfer';
import {qualifyTable,quoteIdent} from '../../shared/utils/sqlUtils';
import {schemaTypes} from '../../shared/utils/schemaTypes';

const schemaName=(engine:Engine,name:string)=>typeof name==='string' && /^[\p{L}\p{N}_$]+$/u.test(name) &&
  (engine==='postgresql'?Buffer.byteLength(name)<=63:engine==='mysql'?name.length<=64 && !/[\ud800-\udfff]/.test(name):name.length<=255);
function schemaType(engine:Engine,type:string) {
  if (typeof type!=='string' || !schemaTypes[engine].test(type)) return false;
  const size=/\((\d+)(?:,(\d+))?\)$/.exec(type);
  if (!size) return true;
  const n=Number(size[1]);
  if (size[2]!==undefined) return n<=(engine==='mysql'?65:1000) &&
    Number(size[2])<=Math.min(n,engine==='mysql'?30:1000);
  return n<=(engine==='postgresql'?10485760:/^char/i.test(type)?255:65535);
}

type Engine='mysql'|'postgresql'|'sqlite';
type Target={database:string;schema?:string;table:string};
function requireValid(value:unknown):asserts value {
  if (!value) throw Error('无法安全创建表，请核对列定义、主键、数据库与目标名称。');
}
function shape(value:object,keys:string[]) {
  requireValid(value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k)));
}
function array(list:unknown[],limit:number) {
  requireValid(Array.isArray(list) && list.length<=limit && Object.keys(list).length===list.length &&
    Array.from(list).every((_,i)=>Object.hasOwn(list,i)));
}

function createStatement(engine:Engine,target:Target,definition:CreateDefinition) {
  const {database,schema,table}=target;
  const mysql=engine==='mysql', pg=engine==='postgresql';
  requireValid(schemaName(engine,table) && (engine==='sqlite' ? !/^sqlite_/i.test(table) : schemaName(engine,database)) &&
    (pg ? !!schema && schemaName(engine,schema) : schema===undefined));
  shape(definition,mysql ? ['columns','primaryKey','mysql'] : ['columns','primaryKey']);
  const {columns,primaryKey}=definition;
  array(columns,512);
  array(primaryKey,mysql?16:32);
  const quote=(name:string)=>quoteIdent(name,engine);
  const names=new Set<string>();
  const terms=columns.map(c=>{
    shape(c,['name','type','nullable']);
    requireValid(schemaName(engine,c.name) && schemaType(engine,c.type) && typeof c.nullable==='boolean');
    names.add(pg?c.name:c.name.toLowerCase());
    return quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL');
  });
  requireValid(columns.length>0 && names.size===columns.length && new Set(primaryKey).size===primaryKey.length &&
    primaryKey.every(k=>columns.some(c=>c.name===k && (engine==='sqlite'||!c.nullable))));
  if (primaryKey.length) terms.push('PRIMARY KEY ('+primaryKey.map(quote).join(', ')+')');
  const qualified=engine==='sqlite'?'main.'+quote(table):qualifyTable(table,engine,database,schema);
  let sql='CREATE TABLE '+qualified+' ('+terms.join(', ')+')';
  if (mysql) {
    const options=definition.mysql!;
    shape(options,['charset','collation']);
    const {charset,collation}=options;
    requireValid([charset,collation].every(s=>typeof s==='string' && /^[A-Za-z0-9_]{1,64}$/.test(s)) &&
      collation.startsWith(charset+'_'));
    sql+=' ENGINE=InnoDB DEFAULT CHARSET='+charset+' COLLATE='+collation;
  }
  return sql;
}

export interface CreatePlan {
  mode:'create';
  pair:SchemaPair;
  source:Extract<CreateResult,{kind:'source'}>;
  target:Extract<CreateResult,{kind:'missing'}>;
  steps:[DeploymentStep];
  blocked:string[];
}

const digest=(s:unknown)=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
function scope({database,schema,table}:TransferTable) { return {database,schema,table}; }
export class CreateRefused extends Error {}

// Only a signed, affirmative probe proves absence. Never treat a failed lookup
// as a missing object, and never use a connector's SQL without reconstructing it.
export async function planCreate(engine:Engine,pair:SchemaPair,from:SqlSchemaCreate,to:SqlSchemaCreate,
    signal:AbortSignal,check:()=>void):Promise<CreatePlan> {
  let source:CreatePlan['source'];
  let sql:string;
  try {
    const value=structuredClone(await from({...scope(pair.source),action:'source'},signal));
    shape(value,['kind','identity','revision','definition']);
    requireValid(value.kind==='source' && digest(value.identity) && digest(value.revision));
    source=value;
    sql=createStatement(engine,pair.target,source.definition);
  } catch {
    check();
    throw new CreateRefused('无法完整复制来源表「'+pair.source.table+'」。请检查权限、列类型、默认值、约束、额外索引及触发器。');
  }
  check();
  let target:CreatePlan['target'];
  try {
    const value=structuredClone(await to({...scope(pair.target),action:'probe',definition:structuredClone(source.definition)},signal));
    shape(value,['kind','identity','sql']);
    requireValid(value.kind==='missing' && digest(value.identity) && value.sql===sql);
    target=value;
  } catch {
    check();
    throw new CreateRefused('无法确认目标「'+pair.target.table+'」可新建。请检查同名对象、库和 Schema、查看及创建权限。');
  }
  check();
  return {mode:'create',pair,source,target,blocked:[],steps:[{
    kind:'table',id:randomUUID(),name:pair.target.table,sql,dependsOn:[],
  }]};
}

export function sameCreatePlan(before:CreatePlan,current:CreatePlan) {
  return isDeepStrictEqual(before.source,current.source) && isDeepStrictEqual(before.target,current.target);
}

export async function executeCreate(plan:CreatePlan,to:SqlSchemaCreate,signal:AbortSignal) {
  const {source,target,pair}=plan;
  const result=structuredClone(await to({...scope(pair.target),action:'create',expected:target.identity,
    definition:structuredClone(source.definition),sql:target.sql},signal));
  // By the time the response reaches the host the table may have committed.
  // Missing or malformed evidence is never a failed transaction we can retry.
  shape(result,['kind','identity','definition','rows']);
  requireValid(result.kind==='created' && digest(result.identity) && result.identity!==source.identity &&
    result.identity!==target.identity && result.rows===0 && isDeepStrictEqual(result.definition,source.definition));
}
