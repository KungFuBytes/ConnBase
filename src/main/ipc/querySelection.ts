const identifier=/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const unsafe=/^(?:__proto__|constructor|prototype|true|false|null|current_\w+|localtime|localtimestamp|session_user|system_user|user|default|rowid|_rowid_|oid)$/i;
export interface QueryTable {database:string;table:string;schema?:string}

/** Recognize only direct projections. No SQL or predicate literals are retained or executed by the editor. */
export function simpleSelection(sql:string, dialect:string, database:string|undefined, names?:string[],boundCount?:number):QueryTable|undefined {
  if (boundCount!==undefined && (!Number.isSafeInteger(boundCount) || boundCount<1 || boundCount>1024)) return;
  if (!database || database.length>256 || /[\x00-\x1f\x7f]/.test(database) ||
      !['mysql','postgresql','sqlite'].includes(dialect) || typeof sql!=='string' || sql.length>16384) return;
  if (names && (!names.length || names.length>128 || new Set(names).size!==names.length ||
      names.some(n=>!identifier.test(n) || unsafe.test(n)))) return;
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
  if(!take('SELECT')) return;
  if(!take('*')){
    let c=0;
    do {
      const field=name();
      if(!field || (names && field!==names[c])) return;
      c++;
    } while(take(','));
    if(names && c!==names.length) return;
  }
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
  let slots=0;
  if(take('WHERE')){
    do{
      if(!name()) return;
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
      if(!name()) return;
      if(!take('DESC')) take('ASC');
    }while(take(','));
  }
  if(take('LIMIT')){
    if(!/^\d+$/.test(pop()) || (take('OFFSET') && !/^\d+$/.test(pop()))) return;
  }
  take(';');
  if(at!==tokens.length || slots!==(boundCount??0)) return;
  return schema?{database,table,schema}:{database,table};
}
