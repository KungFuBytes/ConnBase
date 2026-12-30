const identifier=/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const aliasKeywords=new Set((
  'AS SELECT DISTINCT ALL FROM WHERE AND OR NOT IS IN LIKE BETWEEN EXISTS GROUP HAVING ORDER BY ASC DESC '+
  'LIMIT OFFSET FETCH FIRST NEXT ROW ROWS ONLY FOR UPDATE SHARE LOCK MODE NOWAIT SKIP LOCKED '+
  'JOIN LEFT RIGHT INNER OUTER FULL CROSS NATURAL STRAIGHT_JOIN LATERAL ON USING UNION EXCEPT INTERSECT '+
  'WINDOW QUALIFY OVER PARTITION TABLESAMPLE WITH RECURSIVE TABLE INDEX INDEXED FORCE USE IGNORE '+
  'INSERT DELETE ALTER DROP CREATE REPLACE SET RETURNING VALUES INTO COLLATE CASE WHEN THEN ELSE END'
).split(' '));
const unsafe=/^(?:__proto__|constructor|prototype|true|false|null|current_\w+|localtime|localtimestamp|session_user|system_user|user|default|rowid|_rowid_|oid)$/i;
export interface QueryTable {database:string;table:string;schema?:string}

/** Recognize only direct projections. No SQL or predicate literals are retained or executed by the editor. */
export function simpleSelection(sql:string, dialect:string, database:string|undefined, names?:string[],boundCount?:number):QueryTable|undefined {
  if (boundCount!==undefined && (!Number.isSafeInteger(boundCount) || boundCount<1 || boundCount>1024)) return;
  if (!database || database.length>256 || /[\x00-\x1f\x7f]/.test(database) ||
      !['mysql','postgresql','sqlite'].includes(dialect) || typeof sql!=='string' || sql.length>16384) return;
  const fieldKey=(name:string)=>dialect==='postgresql'?name:name.toLowerCase();
  if (names && (!names.length || names.length>128 ||
      names.some(n=>typeof n!=='string' || !identifier.test(n) || unsafe.test(n)) ||
      new Set(names.map(fieldKey)).size!==names.length)) return;
  const scan=/[ \t\r\n]+|'(?:''|[^'\\\x00-\x1f])*'|"[a-z_][a-z0-9_]*"|\x60[a-z_][a-z0-9_]*\x60|[a-z_][a-z0-9_]*|-?\d+(?:\.\d+)?|\$[1-9]\d*|\?|!=|<>|<=|>=|[=<>.,;*]/iy;
  const tokens:string[]=[];
  for(let i=0;i<sql.length;){
    const word=scan.exec(sql)?.[0];
    if(!word || tokens.length>=512 || (i && /[a-z0-9_]/i.test(sql[i-1]) && /^[a-z0-9_]/i.test(word))) return;
    if(!/^\s/.test(word)) tokens.push(word);
    i=scan.lastIndex;
  }
  let at=0;
  const pop=()=>tokens[at++]??'';
  const take=(keyword:string)=>{
    if(tokens[at]?.toUpperCase()!==keyword) return false;
    at++;
    return true;
  };
  const name=()=>{
    const raw=pop();
    const quoted=raw.startsWith(dialect==='mysql'?'\x60':'"');
    const n=quoted?raw.slice(1,-1):dialect==='postgresql'?raw.toLowerCase():raw;
    return identifier.test(n) && !unsafe.test(n)?n:undefined;
  };
  // Resolve qualifiers only after FROM is known. They never become write targets.
  const qualifiers=new Set<string>();
  const unqualified=new Set<string>();
  const column=(star=false)=>{
    if(star && take('*')) return '*';
    const first=name();
    if(!first) return;
    if(!take('.')){
      unqualified.add(first);
      return first;
    }
    qualifiers.add(first);
    return star && take('*')?'*':name();
  };
  if(!take('SELECT')) return;
  const fields=new Set<string>();
  do {
    const field=column(fields.size===0);
    if(field==='*') break;
    if(!field || fields.has(fieldKey(field)) || (names && field!==names[fields.size])) return;
    fields.add(fieldKey(field));
  } while(take(','));
  if(names && fields.size && fields.size!==names.length) return;
  if(!take('FROM')) return;
  let table=name();
  let schema:string|undefined;
  if(!table) return;
  if(take('.')){
    if(dialect==='postgresql') schema=table;
    else if(table!==(dialect==='sqlite'?'main':database)) return;
    table=name();
    if(!table) return;
  }
  if(dialect==='postgresql' && !schema) return;
  let alias:string|undefined;
  if(take('AS') || (tokens[at] && !/^(?:WHERE|ORDER|LIMIT|;)$/i.test(tokens[at]))){
    if(aliasKeywords.has(tokens[at]?.toUpperCase())) return;
    alias=name();
    if(!alias) return;
  }
  let slots=0;
  if(take('WHERE')){
    do{
      if(!column()) return;
      if(take('IS')) {
        take('NOT');
        if(!take('NULL')) return;
      } else {
        if(!['=','<>','!=','<','>','>=','<='].includes(pop())) return;
        const literal=pop();
        // Only the host binder knows the occurrence count, including repeated named parameters.
        if(boundCount!==undefined && literal===(dialect==='postgresql'?'$'+(slots+1):'?')) slots++;
        else if(!literal.startsWith("'") && !/^(?:-?\d+(?:\.\d+)?|true|false)$/i.test(literal)) return;
      }
    }while(take('AND'));
  }
  if(take('ORDER')){
    if(!take('BY')) return;
    do{
      if(!column()) return;
      if(!take('DESC')) take('ASC');
    }while(take(','));
  }
  if(take('LIMIT')){
    if(!/^\d+$/.test(pop()) || (take('OFFSET') && !/^\d+$/.test(pop()))) return;
  }
  take(';');
  if(at!==tokens.length || slots!==(boundCount??0)) return;
  // A bare PostgreSQL alias can stand for a composite row rather than a column.
  if(alias && dialect==='postgresql' && unqualified.has(alias)) return;
  const qualifier=alias??table;
  for(const ref of qualifiers) {
    if(dialect==='sqlite' ? ref.toLowerCase()!==qualifier.toLowerCase() : ref!==qualifier) return;
  }
  return schema?{database,table,schema}:{database,table};
}
