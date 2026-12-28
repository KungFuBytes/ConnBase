import type { Completion, CompletionResult } from '@codemirror/autocomplete';
import { MSSQL, MySQL, PLSQL, PostgreSQL, SQLite } from '@codemirror/lang-sql';
import type { syntaxTree } from '@codemirror/language';
import { quoteIdent, type SqlDialect } from '../../../shared/utils/sqlUtils';

type Tree = ReturnType<typeof syntaxTree>;
type Node = Tree['topNode'];
export interface CatalogTable {
  schema?: string;
  name: string;
  columns?: {name:string; type?:string; primaryKey?:boolean; nullable?:boolean}[];
}
export interface SqlIssue { from:number; to:number; line:number; message:string }
export const inspectLimit = 128 * 1024;
const maxIssues = 20;

export function sqlLanguage(dialect: SqlDialect) {
  switch (dialect) {
    case 'mysql': case 'oceanbase': return MySQL;
    case 'postgresql': case 'kingbase': case 'opengauss': return PostgreSQL;
    case 'mssql': return MSSQL;
    case 'dameng': return PLSQL;
    default: return SQLite;
  }
}

const key = (path: string[]) => JSON.stringify(path.map(s=>s.toLowerCase()));
const fullName = (table: CatalogTable) => [table.schema,table.name].filter(Boolean).join('.');

export function createCatalog(tables: CatalogTable[], database?: string) {
  const lookup = new Map<string,CatalogTable|null>();
  const names: Record<string,string[]> = Object.create(null);
  function add(parts:string[], table:CatalogTable) {
    const id = key(parts);
    // Case folding or an unknown search_path can make two relations look identical.
    lookup.set(id, lookup.has(id) ? null : table);
  }
  for (const table of tables) {
    add([table.name],table);
    const qualifier=table.schema || database;
    if (qualifier) add([qualifier,table.name],table);
    if (table.schema) names[fullName(table)] = table.columns?.map(c=>c.name) ?? [];
  }
  for (const table of tables) names[table.name] = lookup.get(key([table.name]))?.columns?.map(c=>c.name) ?? [];
  return {lookup,names};
}

export type SqlCatalog = ReturnType<typeof createCatalog>;

function children(parent: Node) {
  const nodes: Node[]=[];
  for (let n=parent.firstChild;n;n=n.nextSibling) {
    if (!n.name.endsWith('Comment')) nodes.push(n);
  }
  return nodes;
}

const text = (sql:string,node?:Node)=>node ? sql.slice(node.from,node.to) : '';
const word = (sql:string,node?:Node)=>node?.name === 'Keyword' ? text(sql,node).toUpperCase() : '';
const plain = (n?:Node)=>n?.name === 'Identifier' || n?.name === 'QuotedIdentifier';
function unquote(sql:string,n:Node) {
  const token = text(sql,n);
  if (n.name !== 'QuotedIdentifier') return token;
  const close = token.at(-1)!;
  return token.slice(1,-1).replaceAll(close+close,close);
}
function parts(sql:string,node:Node) {
  return node.name === 'CompositeIdentifier'
    ? children(node).filter(plain).map(n=>unquote(sql,n))
    : plain(node) ? [unquote(sql,node)] : [];
}

// Deliberately skip scopes we cannot resolve without knowing the server's name
// resolution rules. A metadata gap must not turn into an unknown-column error.
function scope(sql: string, nodes: Node[], catalog: SqlCatalog) {
  const from=nodes.findIndex(n=>word(sql,n)==='FROM');
  if (from < 1 || word(sql,nodes[0])!=='SELECT') return;
  const sources=new Map<string,CatalogTable|undefined>();
  const references=new Set<number>();
  let count=0;
  let only: CatalogTable|undefined;
  let inFrom=true;
  function set(path:string[], table?:CatalogTable) {
    const id=key(path);
    sources.set(id,sources.has(id) ? undefined : table);
  }
  for (let i=0; i<nodes.length; i++) {
    const n=nodes[i], w=word(sql,n);
    if (i && ['SELECT','WITH','UNION','INTERSECT','EXCEPT'].includes(w)) return;
    if (n.name==='Parens' && /\b(?:SELECT|WITH)\b/i.test(text(sql,n))) return;
    if (i<from || !inFrom) continue;
    if (['WHERE','GROUP','HAVING','ORDER','LIMIT','OFFSET','FETCH'].includes(w)) {inFrom=false;continue;}
    if (text(sql,n)===',') return;
    if (w!=='FROM' && w!=='JOIN') continue;
    const table=nodes[i+1];
    if (!table || nodes[i+2]?.name==='Parens') return;
    const path=parts(sql,table);
    if (!path.length || path.length>2) return;
    references.add(table.from);
    const source=catalog.lookup.get(key(path)) ?? undefined;
    count++;
    only=source;
    const next=nodes[i+2];
    const alias=word(sql,next)==='AS' ? nodes[i+3] : next;
    if (plain(alias)) set([unquote(sql,alias)],source);
    else {
      set([path.at(-1)!],source);
      if (path.length>1) set(path,source);
    }
  }
  return {from,sources,references,only:count===1 ? only : undefined};
}

export function suggestSqlFields(sql: string, pos: number, dialect: SqlDialect, catalog: SqlCatalog, parsed?: Tree): CompletionResult|undefined {
  if (sql.length>inspectLimit) return;
  const tree=parsed ?? sqlLanguage(dialect).language.parser.parse(sql);
  if (tree.length<sql.length) return;
  const at=tree.resolveInner(pos,-1);
  if (at.name!=='.' && !plain(at)) return;
  const chain=at.parent;
  if (chain?.name!=='CompositeIdentifier' || chain.parent?.name!=='Statement') return;
  const ref=scope(sql,children(chain.parent),catalog);
  if (!ref || ref.references.has(chain.from)) return;
  const path=children(chain).filter(n=>n.to<=at.from && plain(n)).map(n=>unquote(sql,n));
  const source=ref.sources.get(key(path));
  if (!source?.columns?.length) return;
  const options: Completion[]=source.columns.map(c=>({
    label:c.name, type:'property',
    detail:[fullName(source),c.type,c.primaryKey?'主键':'',c.nullable===false?'NOT NULL':''].filter(Boolean).join(' · '),
    apply:quoteIdent(c.name,dialect),
  }));
  return {from:at.name==='.' ? pos : at.from, to:at.to, options};
}

function systemField(name:string,dialect:SqlDialect) {
  if (dialect==='sqlite') return /^(rowid|oid|_rowid_)$/i.test(name);
  if (dialect==='postgresql' || dialect==='kingbase' || dialect==='opengauss') return /^(ctid|oid|tableoid|xmin|xmax|cmin|cmax)$/i.test(name);
  return false;
}

export function inspectSql(sql: string, dialect: SqlDialect, catalog: SqlCatalog): SqlIssue[] {
  if (!sql.trim() || sql.length>inspectLimit) return [];
  const tree=sqlLanguage(dialect).language.parser.parse(sql);
  const issues:SqlIssue[]=[];
  const add = (from:number,to:number,message:string)=>{
    if (issues.length<maxIssues) issues.push({from,to,message,line:sql.slice(0,from).split('\n').length});
  };
  tree.iterate({enter(node){
    if (issues.length>=maxIssues) return false;
    if (node.name==='BlockComment' && !sql.slice(node.from,node.to).endsWith('*/')) add(node.from,node.to,'块注释缺少结束符 */');
    if (node.name==='QuotedIdentifier' || node.name==='String') {
      const raw=sql.slice(node.from,node.to);
      if (/^['"\x60]/.test(raw) && (raw.length===1 || !raw.endsWith(raw[0]))) add(node.from,node.to,'引号尚未闭合');
    }
    if (node.type.isError) {
      const parent=node.node.parent;
      if (parent?.name==='Parens' && !sql.slice(parent.from,parent.to).endsWith(')')) add(parent.from,parent.from+1,'左括号缺少配对的右括号');
      else if (sql.slice(node.from,node.to)===')') add(node.from,node.to,'右括号缺少配对的左括号');
    }
  }});
  // An incomplete parse is not sufficient evidence for column diagnostics.
  if (issues.length) return issues;
  const fields=new Map<CatalogTable,Set<string>>();
  const check = (table:CatalogTable|undefined, node:Node)=>{
    if (!table?.columns?.length) return;
    const name=unquote(sql,node);
    if (systemField(name,dialect)) return;
    if (!fields.has(table)) fields.set(table,new Set(table.columns.map(c=>c.name.toLowerCase())));
    if (!fields.get(table)!.has(name.toLowerCase())) add(node.from,node.to,fullName(table)+' 的已加载结构中没有列「'+name+'」');
  };
  for (const statement of children(tree.topNode)) {
    if (statement.name!=='Statement' || issues.length>=maxIssues) continue;
    const tokens=children(statement);
    const ref=scope(sql,tokens,catalog);
    if (!ref) continue;
    for (let i=1; i<tokens.length && issues.length<maxIssues; i++) {
      const n=tokens[i], next=tokens[i+1];
      if (i===ref.from-1 && text(sql,n)===',') add(n.from,n.to,'FROM 前多了逗号');
      if (n.name==='CompositeIdentifier' && !ref.references.has(n.from) && next?.name!=='Parens') {
        const identifiers=children(n).filter(plain);
        const column=identifiers.pop();
        if (!column || !identifiers.length || column.to!==n.to) continue;
        const owner=ref.sources.get(key(identifiers.map(x=>unquote(sql,x))));
        check(owner,column);
      } else if (i<ref.from && ref.only && plain(n) &&
          (i===1 || text(sql,tokens[i-1])===',') && (i===ref.from-1 || text(sql,next)===',' || word(sql,next)==='AS')) {
        check(ref.only,n);
      }
    }
  }
  return issues;
}
