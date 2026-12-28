import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import type {SchemaInspection, SchemaSession, SchemaStep} from '../../../sdk/adapter';
import type {DeploymentPlan, DeploymentStep, SchemaPair} from '../../shared/types/schemaDeployment';
import type {TransferTable} from '../../shared/types/transfer';
import type {ColumnMeta, IndexMeta} from '../../shared/types/database';
import {qualifyTable,quoteIdent} from '../../shared/utils/sqlUtils';
import {schemaTypes} from '../../shared/utils/schemaTypes';

type Engine = DeploymentPlan['engine'];
export interface PlannedStep extends DeploymentStep { operation:SchemaStep }
export interface TablePlan {
  mode:'alter';
  pair:SchemaPair;
  source:SchemaInspection;
  target:SchemaInspection;
  steps:PlannedStep[];
  blocked:string[];
}

const identifier = (s:string) => typeof s==='string' && /^[\p{L}\p{N}_$]{1,255}$/u.test(s);
const digest = (s:string) => typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const named = (list:{name:string}[]) => Array.isArray(list) && list.length<=4096 &&
  list.every(item=>typeof item.name==='string' && item.name.length>0) &&
  new Set(list.map(item=>item.name)).size===list.length;
export async function inspectTable(session:SchemaSession, table:TransferTable) {
  const snap=structuredClone(await session.inspect());
  const t=snap.structure;
  if (!digest(snap.identity) || !digest(snap.revision) || t.table!==table.table || t.schema!==table.schema ||
      t.database!==table.database || !named(t.columns) || !t.columns.length || !named(t.indexes) ||
      !Array.isArray(t.foreignKeys) || !Array.isArray(snap.addableColumns) || !Array.isArray(snap.addableIndexes) ||
      !t.indexes.every(i=>Array.isArray(i.columns)) || JSON.stringify(snap).length>1_000_000) {
    throw Error('无法确认表结构。');
  }
  return snap;
}

function canonical(engine:Engine,target:TransferTable,op:SchemaStep) {
  const q=(s:string)=>quoteIdent(s,engine);
  const table=engine==='sqlite' ? q(target.table) : qualifyTable(target.table,engine,target.database,target.schema);
  const prefix=engine==='sqlite'?'main.':'';
  return op.kind==='column' ? 'ALTER TABLE '+prefix+table+' ADD COLUMN '+q(op.name)+' '+op.type :
    'CREATE INDEX '+prefix+q(op.name)+' ON '+table+' ('+op.columns.map(q).join(', ')+')';
}

const plain = (col:ColumnMeta) => col.nullable===true && !col.primaryKey && !col.autoIncrement &&
  !col.comment && col.defaultValue===null;
const normal = (index:IndexMeta) => index.unique===false && !index.primary;
const sameColumn = (a:ColumnMeta,b:ColumnMeta) => a.type===b.type && a.nullable===b.nullable &&
  a.defaultValue===b.defaultValue && a.primaryKey===b.primaryKey && !!a.autoIncrement===!!b.autoIncrement &&
  (a.comment??'')===(b.comment??'');

export function planPair(engine:Engine,pair:SchemaPair,source:SchemaInspection,target:SchemaInspection,
    session:SchemaSession):TablePlan {
  const from=source.structure, to=target.structure;
  const blocked:string[]=[], steps:PlannedStep[]=[];
  const fold=(name:string)=>engine==='postgresql'?name:name.toLowerCase();
  function add(op:SchemaStep,dependsOn:string[]) {
    const sql=canonical(engine,pair.target,op);
    if (session.statement(structuredClone(op))!==sql) throw Error('连接器语句未通过核验。');
    const id=randomUUID();
    steps.push({id,name:op.name,kind:op.kind,operation:op,sql,dependsOn});
    return id;
  }
  const available=new Map<string,string>();
  const original=new Map(from.columns.map(c=>[c.name,c]));
  let suffix=true, previous='';
  to.columns.forEach((c,i)=>{
    const src=original.get(c.name);
    if (from.columns[i]?.name!==c.name) suffix=false;
    if (!src) blocked.push('仅目标存在列 '+c.name+'，保留原列');
    else if (!sameColumn(src,c)) blocked.push('列 '+c.name+' 定义不同，需手动评审');
    else available.set(c.name,'');
  });
  if (!suffix) blocked.push('已有列顺序或名称不同，不能直接追加');
  const existing=new Set(to.columns.map(c=>c.name));
  const folded=new Set(to.columns.map(c=>fold(c.name)));
  for (const c of from.columns) {
    if (existing.has(c.name)) continue;
    if (!suffix || folded.has(fold(c.name)) || !identifier(c.name) || !plain(c) ||
        !source.addableColumns.includes(c.name) || !schemaTypes[engine].test(c.type) ||
        from.foreignKeys.some(key=>key.column===c.name)) {
      blocked.push('列 '+c.name+' 的定义或前置列不支持自动追加');
      suffix=false;
      continue;
    }
    previous=add({kind:'column',name:c.name,type:c.type},previous?[previous]:[]);
    available.set(c.name,previous);
    folded.add(fold(c.name));
  }
  for (const idx of from.indexes) {
    const found=to.indexes.find(i=>fold(i.name)===fold(idx.name));
    if (found) {
      if (!equal(found,idx)) blocked.push('索引 '+idx.name+' 定义不同，保留原索引');
      continue;
    }
    if (!normal(idx) || !identifier(idx.name) || !source.addableIndexes.includes(idx.name) ||
        !idx.columns.length || idx.columns.length>(engine==='mysql'?16:32) ||
        new Set(idx.columns.map(fold)).size!==idx.columns.length ||
        idx.columns.some(c=>!identifier(c)||!available.has(c))) {
      blocked.push('索引 '+idx.name+' 的类型或引用列需手动评审');
      continue;
    }
    const dependencies=idx.columns.map(c=>available.get(c)!).filter(Boolean);
    add({kind:'index',name:idx.name,columns:[...idx.columns]},dependencies);
  }
  for (const idx of to.indexes) if (!from.indexes.some(i=>fold(i.name)===fold(idx.name))) {
    blocked.push('仅目标存在索引 '+idx.name+'，保留原索引');
  }
  if (!equal(from.foreignKeys,to.foreignKeys)) blocked.push('外键差异需手动评审');
  return {mode:'alter',pair,source,target,steps,blocked};
}

export function unchanged(before:SchemaInspection,after:SchemaInspection) {
  return before.identity===after.identity && before.revision===after.revision && equal(before.structure.columns,after.structure.columns)
    && equal(before.structure.indexes,after.structure.indexes) && equal(before.structure.foreignKeys,after.structure.foreignKeys);
}

export function verified(before:SchemaInspection,after:SchemaInspection,op:SchemaStep) {
  const a=before.structure, b=after.structure;
  if (before.identity!==after.identity || before.revision===after.revision || !equal(a.foreignKeys,b.foreignKeys)) return false;
  const remaining=b.indexes.filter(i=>op.kind!=='index' || i.name!==op.name);
  if (remaining.length!==a.indexes.length || !a.indexes.every(i=>equal(i,remaining.find(x=>x.name===i.name)))) return false;
  if (op.kind==='column') {
    const col=b.columns.at(-1)!;
    return col.name===op.name && plain(col) && col.type.toUpperCase()===op.type.toUpperCase()
      && equal(a.columns,b.columns.slice(0,-1));
  }
  const idx=b.indexes.find(i=>i.name===op.name);
  return !!idx && normal(idx) && equal(idx.columns,op.columns) && equal(a.columns,b.columns);
}
