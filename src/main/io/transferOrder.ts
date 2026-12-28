import type { TableStructure } from '../../shared/types/database';
import { quoteIdent } from '../../shared/utils/sqlUtils';
import { TransferConflict } from './transferReview';

const invalid='无法核实目标表外键信息，请检查表结构和读取权限。';
const identifier=(value:unknown):value is string=>
  typeof value==='string' && !!value && value.length<=1024 && !/[\0\uFFFD]/u.test(value);
// SQLite resolves ASCII case-insensitively, including names in REFERENCES clauses.
export const ascii=(name:string)=>name.replace(/[A-Z]/g,c=>c.toLowerCase());

export function targetRelations(type:string,structure:TableStructure) {
  if (type!=='mysql' && type!=='postgresql' && type!=='sqlite') throw new TransferConflict(invalid);
  const {database,schema,table,columns,foreignKeys}=structure;
  const scope=type==='mysql'?database:type==='sqlite'?'main':schema;
  if (!identifier(scope) || !Array.isArray(foreignKeys)) throw new TransferConflict(invalid);
  const names=new Set(columns.map(c=>type==='sqlite'?ascii(c.name):c.name));
  const parents=new Map<string,{scope:string;table:string}>();
  const rows:string[]=[];
  for (const fk of foreignKeys) {
    if (!fk || !identifier(fk.name) || !identifier(fk.column) ||
        !names.has(type==='sqlite'?ascii(fk.column):fk.column) || !identifier(fk.referencedTable) ||
        !(identifier(fk.referencedColumn) || (type==='sqlite' && fk.referencedColumn==='')) ||
        (type==='sqlite'?fk.referencedSchema!==undefined:!identifier(fk.referencedSchema)) ||
        (fk.onUpdate!==undefined && !identifier(fk.onUpdate)) || (fk.onDelete!==undefined && !identifier(fk.onDelete))) {
      throw new TransferConflict(invalid);
    }
    // SQLite's PRAGMA omits the schema and returns an empty referencedColumn for an implicit PK.
    const namespace=type==='sqlite'?'main':fk.referencedSchema!;
    const name=fk.referencedTable;
    const parent={scope:namespace,table:name};
    parents.set(JSON.stringify([namespace,type==='sqlite'?ascii(name):name]),parent);
    rows.push(JSON.stringify([fk.name,fk.column,namespace,name,fk.referencedColumn,fk.onUpdate,fk.onDelete]));
  }
  // MySQL does not guarantee KEY_COLUMN_USAGE row order. Bind the full set of
  // reported edges, including composite columns, even when they share a parent.
  // SQLite reports implicit parent columns in the order of the parent PK.
  // Preserve both orders so swapping two columns invalidates a pending preview.
  const signature=JSON.stringify([type,database,schema,table,columns,type==='sqlite'?rows:rows.sort(),
    type==='sqlite'?structure.indexes?.filter(i=>i.primary).map(i=>i.columns):undefined]);
  const selfReference=parents.has(JSON.stringify([scope,type==='sqlite'?ascii(table):table]));
  return {signature,type:type as 'sqlite'|'mysql'|'postgresql',scope,table,selfReference,parents:[...parents.values()]};
}

export type TargetRelations=ReturnType<typeof targetRelations>;

export function transferOrder(targets:TargetRelations[]) {
  const pending=targets.map(({type,table,parents},index)=>{
    const dependsOn=new Set<string>(),externalParents=new Set<string>();
    for (const ref of parents) {
      const match=targets.find(t=>t.scope===ref.scope &&
        (type==='sqlite'?ascii(t.table)===ascii(ref.table):t.table===ref.table));
      if (match) {
        // Self references are ordered within this table, never as a table dependency.
        if (match.table!==table) dependsOn.add(match.table);
      } else {
        // The server may or may not fold MySQL identifiers. Never guess that a
        // case-only mismatch denotes a different table outside this batch.
        if (type==='mysql' && targets.some(t=>t.scope.toLowerCase()===ref.scope.toLowerCase() &&
            t.table.toLowerCase()===ref.table.toLowerCase()))
          throw new TransferConflict('无法核实 MySQL 外键引用的大小写，请使用目录中的实际库名和表名。');
        externalParents.add(quoteIdent(ref.scope,type)+'.'+quoteIdent(ref.table,type));
      }
    }
    return {index,targetTable:table,dependsOn:[...dependsOn].sort(),externalParents:[...externalParents].sort()};
  });
  const resolved=new Set<string>();
  const order:typeof pending=[];
  while (pending.length) {
    const i=pending.findIndex(t=>t.dependsOn.every(name=>resolved.has(name)));
    if (i===-1) throw new TransferConflict('目标表存在循环外键，无法安排传输顺序。请核对以下表及其父表：'+
      pending.map(t=>t.targetTable).join('、')+'。');
    const [next]=pending.splice(i,1);
    resolved.add(next.targetTable);
    order.push(next);
  }
  return order;
}
