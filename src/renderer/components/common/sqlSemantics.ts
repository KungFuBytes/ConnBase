import type { Completion, CompletionResult } from '@codemirror/autocomplete';
import { MSSQL, MySQL, PLSQL, PostgreSQL, SQLite } from '@codemirror/lang-sql';
import type { syntaxTree } from '@codemirror/language';
import { quoteIdent, type SqlDialect } from '../../../shared/utils/sqlUtils';

type Tree = ReturnType<typeof syntaxTree>;
type Node = Tree['topNode'];
export interface CatalogTable {
  /** Explicit database for MySQL-compatible sources visible on this connection. */
  database?: string;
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
const fullName = (table: CatalogTable) => [table.schema || table.database,table.name].filter(Boolean).join('.');

export function createCatalog(tables: CatalogTable[], database?: string, partial=false) {
  const lookup = new Map<string,CatalogTable|null>();
  const names: Record<string,string[]> = Object.create(null);
  function add(parts:string[], table:CatalogTable) {
    const id = key(parts);
    // Case folding or an unknown search_path can make two relations look identical.
    lookup.set(id, lookup.has(id) ? null : table);
  }
  for (const table of tables) {
    // A different database is accessible only by its exact explicit qualifier.
    // Never put its tables in the generic schema completion list.
    if (table.database && table.database!==database) {
      if (database && !table.schema) add([table.database,table.name],table);
      continue;
    }
    // A partial directory cannot rule out a same-name table in a different search_path.
    if (!partial || !table.schema) add([table.name],table);
    const qualifier=table.schema || database;
    if (qualifier) add([qualifier,table.name],table);
    // Generic completions must not reveal physical columns behind an alias or CTE.
    if (!partial || !table.schema) names[table.name] = [];
    if (table.schema) names[fullName(table)] = [];
  }
  return {lookup,names,database};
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
function identifier(sql:string,n:Node,dialect:SqlDialect) {
  const id=unquote(sql,n);
  if (n.name==='QuotedIdentifier') return id;
  if (dialect==='postgresql' || dialect==='kingbase' || dialect==='opengauss') return id.toLowerCase();
  if (dialect==='dameng') return id.toUpperCase();
  return id;
}
function parts(node:Node, name:(n:Node)=>string) {
  return node.name === 'CompositeIdentifier'
    ? children(node).filter(plain).map(name)
    : plain(node) ? [name(node)] : [];
}

// A script can switch away from the database or search path selected in the tab.
// We never run the script to discover the effective catalog.
function changesCatalog(sql:string,statement:Node) {
  const tokens=children(statement);
  const first=text(sql,tokens[0]).toUpperCase();
  if (['USE','ATTACH','DETACH'].includes(first)) return true;
  if (!['SET','RESET','ALTER','CREATE','DROP','RENAME','DISCARD'].includes(first)) return false;
  const prefix=tokens.slice(1,5).map(n=>text(sql,n).toUpperCase());
  return prefix.some(w=>['SCHEMA','DATABASE','SEARCH_PATH','CURRENT_SCHEMA','SESSION','TABLE','VIEW','ALL'].includes(w));
}

export function canUseSqlCatalog(sql:string,pos:number,tree:Tree) {
  if (sql.length>inspectLimit || tree.length<sql.length) return false;
  for (let n=tree.topNode.firstChild;n && n.to<=pos;n=n.nextSibling) {
    if (n.name==='Statement' && changesCatalog(sql,n)) return false;
  }
  return true;
}

type Field = NonNullable<CatalogTable['columns']>[number];
type Relation = CatalogTable & { partial?: boolean };
type Derived = { columns: Field[]; partial: boolean; width?: number };
type Bindings = Map<string, Relation | undefined>;
interface Source { qualifier: string[]; relation?: Relation }
type Report = (node: Node, message: string) => void;
interface Caret {
  from: number;
  path?: string[];
  owner?: Relation;
  sources?: Source[];
}

const clause = new Set(['WHERE','GROUP','HAVING','ORDER','LIMIT','OFFSET','FETCH','WINDOW','QUALIFY','FOR','RETURNING']);
const sets = new Set(['UNION','INTERSECT','EXCEPT']);
const maxDepth = 16;
const maxColumns = 2048;

function body(node: Node) {
  const tokens = children(node);
  return tokens.at(-1)?.name === ')' ? tokens.slice(1,-1) : [];
}

function columnList(sql:string, node:Node, name:(n:Node)=>string) {
  const list = body(node);
  if (!list.length || list.length % 2 === 0 ||
      list.some((n,i)=>i%2 ? text(sql,n)!==',' : !plain(n))) return;
  const names = list.filter(plain).map(name);
  if (new Set(names.map(n=>n.toLowerCase())).size===names.length) return names;
}

function derived(name:string, output?:Derived, names?:string[]): Relation|undefined {
  if (!output) return;
  if (names) {
    if (names.length !== output.width) return;
    return {name, columns:names.map((name,i)=>({name,type:!output.partial ? output.columns[i]?.type : undefined}))};
  }
  return {name,columns:output.columns,partial:output.partial};
}

// Resolve each SELECT independently. An unknown or duplicate local binding shadows
// outer scopes. Only expression subqueries may reference their enclosing query.
function analyze(sql:string, statement:Node, dialect:SqlDialect, catalog:SqlCatalog, caret?:Caret, report?:Report) {
  const outputName = (n:Node) => identifier(sql,n,dialect);
  const mysql=dialect==='mysql' || dialect==='oceanbase';
  const exact=['postgresql','kingbase','opengauss','dameng','clickhouse'].includes(dialect);
  const bindingKey=(path:string[])=>exact ? JSON.stringify(path) : key(path);
  const fieldKey=(name:string)=>exact ? name : name.toLowerCase();
  const fields = new Map<Relation,Map<string,Field|null>>();
  const field = (relation:Relation|undefined, name:string) => {
    if (!relation?.columns?.length) return;
    let index = fields.get(relation);
    if (!index) {
      index = new Map();
      for (const c of relation.columns) {
        const k = fieldKey(c.name);
        index.set(k,index.has(k) ? null : c);
      }
      fields.set(relation,index);
    }
    return index.get(fieldKey(name));
  };
  const complete = (r?:Relation) => !!r?.columns?.length && !r.partial;
  const check = (owner:Relation|undefined, node:Node) => {
    const name = outputName(node);
    if (owner && complete(owner) && field(owner,name)===undefined && !systemField(name,dialect)) {
      report?.(node,fullName(owner)+' 的已加载结构中没有列「'+name+'」');
    }
  };
  const keyword = (n?:Node)=>word(sql,n);
  const comma = (n?:Node)=>text(sql,n)===',';
  let budget = 128;

  function query(nodes:Node[], inherited:Bindings, outer:Bindings|undefined, depth:number):Derived|undefined {
    if (!nodes.length || depth>maxDepth || --budget<0) return;
    let ctes = inherited;
    let i=0;
    if (keyword(nodes[0])==='WITH') {
      i++;
      if (keyword(nodes[i])==='RECURSIVE') return;
      const defs: Array<{name:string; names?:string[]; query:Node}> = [];
      ctes = new Map(inherited);
      while (i<nodes.length) {
        if (!plain(nodes[i]) || defs.length>=64) return;
        const name=outputName(nodes[i++]);
        if (defs.some(d=>key([d.name])===key([name]))) return;
        let names:string[]|undefined;
        if (nodes[i]?.name==='Parens') {
          names=columnList(sql,nodes[i++],outputName);
          if (!names) return;
        }
        if (keyword(nodes[i++])!=='AS') return;
        if (text(sql,nodes[i]).toUpperCase()==='NOT') i++;
        if (text(sql,nodes[i]).toUpperCase()==='MATERIALIZED') i++;
        if (nodes[i]?.name!=='Parens') return;
        defs.push({name,names,query:nodes[i++]});
        ctes.set(bindingKey([name]),undefined);
        if (!comma(nodes[i])) break;
        i++;
      }
      for (const d of defs) {
        const output=query(body(d.query),ctes,undefined,depth+1);
        ctes.set(bindingKey([d.name]),derived(d.name,output,d.names));
      }
    }
    let first:Derived|undefined, branches=0;
    for (let j=i;j<=nodes.length;j++) {
      if (j!==nodes.length && !sets.has(keyword(nodes[j]))) continue;
      if (++branches>64) return;
      const out=select(nodes.slice(i,j),ctes,outer,depth);
      if (branches===1) first=out;
      else if (first && (!out || !first.width || first.width!==out.width)) first=undefined;
      i=j+1;
      if (['ALL','DISTINCT'].includes(keyword(nodes[i]))) i++;
    }
    return first;
  }

  function select(nodes:Node[], ctes:Bindings, outer:Bindings|undefined, depth:number):Derived|undefined {
    if (keyword(nodes[0])!=='SELECT' || nodes.slice(1).some(n=>['SELECT','WITH','INTO','LATERAL','APPLY','PIVOT','UNPIVOT'].includes(keyword(n)))) return;
    const from=nodes.findIndex(n=>keyword(n)==='FROM');
    const sources:Source[]=[];
    const local:Bindings=new Map();
    const declarations=new Set<number>();
    const bind=(path:string[], relation?:Relation)=>{
      const id=bindingKey(path);
      local.set(id,local.has(id)?undefined:relation);
    };
    let merged=false;
    for (let i=from;i>=0 && i<nodes.length;i++) {
      const n=nodes[i], w=keyword(n);
      if (clause.has(w)) break;
      if (w==='NATURAL' || w==='USING') merged=true;
      if (w!=='FROM' && w!=='JOIN' && !comma(n)) continue;
      const table=nodes[++i];
      if (!table || sources.length>=64) return;
      declarations.add(table.from);
      const path=parts(table,outputName);
      const subquery=table.name==='Parens';
      if (!subquery && (!path.length || path.length>2 || nodes[i+1]?.name==='Parens')) return;
      const as=keyword(nodes[i+1])==='AS';
      if (as) i++;
      const alias=plain(nodes[i+1]) ? outputName(nodes[++i]) : undefined;
      if (!alias && (as || subquery)) return;
      const name=alias ?? path.at(-1)!;
      let relation:Relation|undefined;
      if (subquery) {
        relation=derived(name,query(body(table),ctes,undefined,depth+1));
      } else {
        const id=bindingKey(path);
        if (path.length===1 && ctes.has(id)) relation=ctes.get(id);
        else {
          relation=catalog.lookup.get(key(path)) ?? undefined;
          if (relation?.database && !mysql) relation=undefined;
          if (relation && (exact || mysql) &&
              (path.at(-1)!==relation.name || path.length===2 && path[0]!== (relation.schema || relation.database || catalog.database))) relation=undefined;
        }
      }
      if (alias && nodes[i+1]?.name==='Parens') {
        declarations.add(nodes[++i].from);
        const names=columnList(sql,nodes[i],outputName);
        if (!names || !relation?.columns || relation.partial || names.length!==relation.columns.length) return;
        const columns=relation.columns;
        relation={name,columns:names.map((name,j)=>({name,type:columns[j].type}))};
      }
      bind([name],relation);
      const qualifier=alias ? [alias] : path.length===1 && relation?.database ? [relation.database,name] : path;
      if (qualifier.length>1) bind(qualifier,relation);
      sources.push({qualifier,relation});
    }
    const bindings:Bindings=new Map(outer);
    for (const [path,source] of local) bindings.set(path,source);
    const known=sources.length>0 && !merged && sources.every(s=>complete(s.relation) && local.get(bindingKey(s.qualifier))===s.relation);
    const unqualified=(node:Node,projection=false) => {
      if (!known) return;
      if (caret?.from===node.from) caret.sources=sources;
      const name=outputName(node);
      const matches=sources.map(s=>field(s.relation,name)).filter(c=>c!==undefined);
      if (matches.length===1) return matches[0] ?? undefined;
      if (matches.length>1) report?.(node,'列「'+name+'」来自多个对象，请用表名或别名限定');
      else if (projection && !outer && sources.length===1) check(sources[0].relation,node);
    };
    const qualified=(node:Node)=>{
      const identifiers=children(node).filter(plain);
      const last=identifiers.at(-1);
      if (!last || identifiers.length<2 || last.to!==node.to) return;
      const owner=bindings.get(bindingKey(identifiers.slice(0,-1).map(outputName)));
      return {owner,last};
    };
    function inspectExpressions(tokens:Node[], level:number, bare=false) {
      if (level>maxDepth) return;
      for (let i=0;i<tokens.length;i++) {
        const n=tokens[i];
        if (declarations.has(n.from)) continue;
        // Output aliases may be legal in GROUP BY, HAVING and ORDER BY.
        if (level===depth && clause.has(keyword(n))) bare=keyword(n)==='WHERE';
        const prev=tokens[i-1];
        if (n.name==='Parens') {
          const inner=body(n);
          if (['SELECT','WITH'].includes(keyword(inner[0]))) query(inner,ctes,bindings,level+1);
          else {
            const aggregate=level===depth && i<from && /^(?:COUNT|SUM|AVG|MIN|MAX)$/i.test(text(sql,prev));
            inspectExpressions(inner,level+1,bare || aggregate);
          }
        } else if (bare && plain(n) && tokens[i+1]?.name!=='Parens' &&
            (!prev || prev.name==='Operator' && !/[:@$]/.test(text(sql,prev)) ||
              ['WHERE','AND','OR','NOT','DISTINCT','BETWEEN'].includes(keyword(prev)) || comma(prev))) {
          unqualified(n);
        } else if (n.name==='CompositeIdentifier' && tokens[i+1]?.name!=='Parens') {
          if (caret?.from===n.from && caret.path) caret.owner=bindings.get(bindingKey(caret.path));
          const ref=qualified(n);
          if (ref && report) check(ref.owner,ref.last);
        }
      }
    }
    inspectExpressions(nodes,depth);

    const out:Derived={columns:[],partial:false,width:0};
    const end=nodes.findIndex(n=>keyword(n)==='FROM' || clause.has(keyword(n)));
    const stop=end<0 ? nodes.length : end;
    if (from>0 && comma(nodes[from-1])) report?.(nodes[from-1],'FROM 前多了逗号');
    let start=['ALL','DISTINCT'].includes(keyword(nodes[1]))?2:1;
    for (let i=start;i<=stop;i++) {
      if (i!==stop && !comma(nodes[i])) continue;
      const part=nodes.slice(start,i);
      start=i+1;
      if (!part.length || out.columns.length>=maxColumns) return;
      const head=part[0], tail=part.at(-1)!;
      if (text(sql,tail)==='*' && (part.length===1 || part.length===2 && head.name==='CompositeIdentifier')) {
        const tables=part.length===1 ? sources.map(s=>s.relation) : [bindings.get(bindingKey(parts(head,outputName)))];
        if (!tables.length || part.length===1 && merged || !tables.every(complete)) {
          out.partial=true;
          out.width=undefined;
          continue;
        }
        for (const table of tables) {
          const cols=table!.columns!;
          if (out.columns.length+cols.length>maxColumns) return;
          for (const c of cols) out.columns.push({name:c.name,type:c.type});
          if (out.width!==undefined) out.width+=cols.length;
        }
        continue;
      }
      if (out.width!==undefined) out.width++;
      const explicit=plain(tail) && keyword(part.at(-2))==='AS';
      const implicit=plain(tail) && part.length>1 && (plain(part.at(-2)) ||
        ['CompositeIdentifier','Parens','Number','String','Bool'].includes(part.at(-2)!.name));
      const alias=explicit || implicit ? outputName(tail) : undefined;
      const single=part.length===(explicit?3:implicit?2:1);
      let source:Field|undefined;
      if (single && plain(head)) {
        source=unqualified(head,true);
      } else if (single && head.name==='CompositeIdentifier') {
        const ref=qualified(head);
        if (ref) source=field(ref.owner,outputName(ref.last)) ?? undefined;
      }
      if (alias || source) out.columns.push({name:alias ?? source!.name,type:source?.type});
      else out.partial=true;
    }
    return out;
  }
  query(children(statement).filter(n=>n.name!==';'),new Map(),undefined,0);
}

function choices(sources:Source[], dialect:SqlDialect):Completion[] {
  const options:Completion[]=[];
  const byName=new Map<string,number>();
  for (const {relation} of sources) for (const c of relation?.columns ?? []) {
    const id=c.name.toLowerCase();
    byName.set(id,(byName.get(id)??0)+1);
  }
  for (const {qualifier,relation} of sources) {
    if (!relation?.columns) continue;
    const localNames = new Set<string>(), repeated = new Set<string>();
    for (const c of relation.columns) {
      const id=c.name.toLowerCase();
      if (localNames.has(id)) repeated.add(id);
      localNames.add(id);
    }
    for (const c of relation.columns) {
      const id=c.name.toLowerCase();
      if (repeated.has(id)) continue;
      const qualify=byName.get(id)!>1;
      options.push({
        label:c.name, type:'property',
        detail:[qualify ? [...qualifier,c.name].join('.') : '',fullName(relation),c.type,c.primaryKey?'主键':'',c.nullable===false?'NOT NULL':''].filter(Boolean).join(' · '),
        apply:(qualify ? [...qualifier,c.name] : [c.name]).map(s=>quoteIdent(s,dialect)).join('.'),
      });
      if (options.length>=maxColumns) return options;
    }
  }
  return options;
}

export function suggestSqlFields(sql: string, pos: number, dialect: SqlDialect, catalog: SqlCatalog, parsed?: Tree, explicit=false): CompletionResult|undefined {
  if (sql.length>inspectLimit) return;
  const tree=parsed ?? sqlLanguage(dialect).language.parser.parse(sql);
  if (!canUseSqlCatalog(sql,pos,tree)) return;
  const at=tree.resolveInner(pos,-1);
  if (at.name!=='.' && !plain(at)) return;
  const chain=at.parent?.name==='CompositeIdentifier' ? at.parent : undefined;
  if (!chain && !explicit) return;
  const path=chain && children(chain).filter(n=>n.to<=at.from && plain(n)).map(n=>identifier(sql,n,dialect));
  if (path && !path.length) return;
  let statement:Node|null=at;
  while (statement && statement.name!=='Statement') statement=statement.parent;
  if (!statement) return;
  const caret:Caret={from:chain?.from ?? at.from,path};
  analyze(sql,statement,dialect,catalog,caret);
  const options=choices(caret.owner ? [{qualifier:[],relation:caret.owner}] : caret.sources ?? [],dialect);
  if (!options.length) return;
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
  const syntax=issues.slice();
  for (const statement of children(tree.topNode)) {
    if (statement.name!=='Statement') continue;
    if (issues.length>=maxIssues || changesCatalog(sql,statement)) break;
    if (syntax.some(issue=>issue.from>=statement.from && issue.from<statement.to)) continue;
    analyze(sql,statement,dialect,catalog,undefined,(node,message)=>add(node.from,node.to,message));
  }
  return issues.sort((a,b)=>a.from-b.from);
}
