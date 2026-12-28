import type { SqlDialect } from '../src/shared/utils/sqlUtils';

export const READ_ONLY_ERROR = '连接已启用只读模式。无法确认此操作只读取数据，已停止执行。';
const deny=():never=>{throw new Error(READ_ONLY_ERROR);};

// Keep literals and identifiers separate from SQL keywords. Never discard server-executable
// comments. Ambiguous quoting is refused because clients do not know the session SQL mode.
function tokensOf(sql:string,mysql:boolean) {
  const tokens:string[]=[];
  let depth=0;
  for(let i=0;i<sql.length;){
    const ch=sql[i];
    if (/\s/u.test(ch)) {i++;continue;}
    if(sql.startsWith('--',i) || (mysql && ch==='#')){
      if(mysql && ch==='-' && !/\s/.test(sql[i+2]??' ')) deny();
      while(i<sql.length && !/[\r\n]/.test(sql[i])) i++;
      continue;
    }
    if(sql.startsWith('/*',i)){
      const end=sql.indexOf('*/',i+2);
      if(end<0||sql[i+2]==='!'||sql[i+2]==='+'||/^M!/i.test(sql.slice(i+2,i+4))||
         sql.slice(i+2,end).includes('/*')) deny();
      i=end+2;continue;
    }
    if (ch==="'" || ch==='"' || ch==='`'){
      let closed=false;
      for(i++;i<sql.length;i++){
        if (sql[i]==='\\') deny();
        if (sql[i]!==ch)continue;
        if (sql[i+1]===ch){i++;continue;}
        closed=true;i++;break;
      }
      if(!closed) deny();
      tokens.push(ch==="'"?'#string':'#identifier');
      continue;
    }
    if(/[\p{L}\p{N}_$\u0080-\uFFFF]/u.test(ch)){
      let j=i+1;
      while(j<sql.length && /[\p{L}\p{N}_$\u0080-\uFFFF]/u.test(sql[j]))j++;
      const word=sql.slice(i,j);
      tokens.push(/^[\x00-\x7f]+$/.test(word)?word.toUpperCase():'#identifier');
      i=j;continue;
    }
    if(ch==='(')depth++;
    if(ch===')' && --depth<0)deny();
    if (ch===':' || ch==='\\' || ch==='\0')deny();
    if (ch==='@' && mysql) {
      if (sql[i+1]!=='@')deny();
      tokens.push('@@');i+=2;continue;
    }
    tokens.push(ch);i++;
  }
  if(depth!==0) deny();
  if(tokens.at(-1)===';')tokens.pop();
  if(!tokens.length || tokens.includes(';'))deny();
  return tokens;
}

const forbidden=new Set((
  'INSERT UPDATE DELETE DROP ALTER CREATE TRUNCATE REPLACE MERGE GRANT REVOKE EXEC EXECUTE CALL VACUUM ATTACH DETACH '+
  'SET LOAD LOAD_FILE INTO OUTFILE DUMPFILE PROCEDURE FLUSH LOCK UNLOCK COMMIT ROLLBACK ANALYZE PREPARE DO HANDLER '+
  'NEXTVAL SETVAL PG_SLEEP DBLINK_EXEC GET_LOCK RELEASE_LOCK RELEASE_ALL_LOCKS'
).split(' '));
const mysqlCalls=new Set((
  'AVG COUNT MAX MIN SUM COUNT_DISTINCT GROUP_CONCAT BIT_AND BIT_OR ABS CEIL CEILING FLOOR ROUND POW POWER MOD SQRT RAND '+
  'ASCII CHAR_LENGTH CHARACTER_LENGTH CONCAT CONCAT_WS LENGTH LOWER UPPER LEFT RIGHT SUBSTR SUBSTRING TRIM LTRIM RTRIM HEX UNHEX '+
  'LOCATE INSTR LPAD RPAD REVERSE FORMAT CAST CONVERT SIGNED UNSIGNED DECIMAL CHAR DATETIME DATE TIME YEAR MONTH DAY HOUR SECOND '+
  'UNIX_TIMESTAMP FROM_UNIXTIME DATE_FORMAT DATE_ADD DATE_SUB DATEDIFF TIMESTAMPDIFF TIMESTAMPADD NOW CURRENT_DATE CURRENT_TIME '+
  'UTC_TIMESTAMP CURRENT_TIMESTAMP CURDATE CURTIME VERSION DATABASE SCHEMA USER CURRENT_USER CONNECTION_ID FOUND_ROWS '+
  'IF IFNULL NULLIF ISNULL COALESCE GREATEST LEAST JSON_EXTRACT JSON_UNQUOTE JSON_LENGTH JSON_TYPE JSON_OBJECT JSON_ARRAY '+
  'ROW_NUMBER RANK DENSE_RANK LAG LEAD FIRST_VALUE LAST_VALUE MD5 SHA1 SHA2'
).split(' '));
const grouping=new Set('SELECT AS IN EXISTS NOT AND OR WHERE WHEN THEN ELSE HAVING ON FROM JOIN OVER BY UNION DISTINCT ALL CASE WHEN VALUES'.split(' '));

/** Calls inside SELECT may write on a writable session. Do not assume an unrecognized routine is pure. */
export function needsRoutineReview(sql:string,dialect:SqlDialect) {
  if (dialect==='mysql' || dialect==='oceanbase') return false; // assertReadOnlySql already checks calls here.
  try {
    const tokens=tokensOf(sql,false);
    return tokens.some((word,i)=>{
      if (tokens[i+1]!=='(') return false;
      if (tokens[i-1]==='.') return true;
      if (word==='COUNT' && tokens[i+2]==='*' && tokens[i+3]===')') return false;
      return !grouping.has(word) && !['(',',','+','-','*','/','=','<','>','|','&','!','%'].includes(word);
    });
  } catch {return true;}
}

/** Conservative client protection. Server grants remain the authoritative access boundary. */
export function assertReadOnlySql(sql:string,dialect?:SqlDialect):void {
  const mysql=dialect==='mysql'||dialect==='oceanbase';
  const tokens=tokensOf(sql,mysql);
  const head=tokens[0];
  if (head==='PRAGMA' && dialect==='sqlite' && /^(TABLE_INFO|TABLE_XINFO|INDEX_LIST|INDEX_INFO|FOREIGN_KEY_LIST|DATABASE_LIST|COMPILE_OPTIONS)$/.test(tokens[1])
    && !tokens.includes('=') && !tokens.some(t=>forbidden.has(t)))return;
  if(!['SELECT','WITH','EXPLAIN','DESC','DESCRIBE','SHOW'].includes(head))deny();
  if((head==='WITH'||head==='EXPLAIN') && !tokens.includes('SELECT'))deny();
  if(head==='SHOW' && tokens[1]==='CREATE' && ['TABLE','VIEW','DATABASE'].includes(tokens[2]))tokens.splice(1,1);
  for (let i=0;i<tokens.length;i++){
    const word=tokens[i];
    if(forbidden.has(word)) deny();
    if (!mysql || tokens[i+1]!=='(')continue;
    if(tokens[i-1]==='.')deny();
    if(!mysqlCalls.has(word) && !grouping.has(word) && !['(',',','+','-','*','/','=','<','>','|','&','!','%'].includes(word))deny();
  }
}
