import { describe, expect, it } from 'vitest';
import { sqlParameters, bindParameters, hideParameterDetails } from '../src/shared/utils/sqlParameters';
import { buildExplainStatement, formatSqlPro } from '../src/shared/utils/sqlFormatter';
import { splitSqlStatements } from '../src/shared/utils/sqlUtils';

describe('named SQL parameters', () => {
  it('ignores quoted data, identifiers, casts and comments and groups repeated names', () => {
    expect(sqlParameters("SELECT :id::int, :id, :other, ':ignore''d', \":identifier\", $$:dollar$$, $tag$:x$tag$ /* :y /* :y */ */ -- :end", 'postgresql')).toEqual(['id','other']);
    expect(sqlParameters("SELECT :id, ':id', :n # :x\n, :v -- :y", 'mysql')).toEqual(['id','n','v']);
    expect(sqlParameters('SELECT :id, [:x], $n, :n /* :y */', 'sqlite')).toEqual(['id','n']);
    expect(sqlParameters("SELECT ':a', 'http://host/path:var', a::int", 'postgresql')).toEqual([]);
    expect(sqlParameters("SELECT :__proto__, :constructor, :a", 'mysql')).toEqual(['__proto__','constructor','a']);
  });
  it.each(["SELECT 'bad :id", "SELECT :id, 'ambig\\'quote'", 'SELECT :v /*! hidden */', 'SELECT :v /* unclosed', 'SELECT :v --x', 'SELECT :v$name'])('fails closed for ambiguous syntax %s', text => {
    expect(()=>sqlParameters(text,'mysql')).toThrow();
  });
  it('refuses unsupported dialects and bounds all repetition', () => {
    expect(()=>sqlParameters('SELECT :id','dameng')).toThrow(/方言/);
    expect(()=>sqlParameters('SELECT '+':n,'.repeat(1025),'postgresql')).toThrow();
    expect(()=>sqlParameters('SELECT '+Array.from({length:65},(_,i)=>':p'+i).join(','),'mysql')).toThrow();
    expect(()=>sqlParameters('SELECT :p, $t$:x','postgresql')).toThrow();
    expect(()=>sqlParameters('SELECT :p, arr[1:upper]','postgresql')).toThrow();
    expect(()=>bindParameters('SELECT :id','sqlite',[])).toThrow();
  });
  it.each(['sqlite','mysql','postgresql'] as const)('keeps all argument values outside SQL for %s', dialect=>{
    const {sql,values} = bindParameters('SELECT :name, :name, :flag, :nil, 1-:v, :n',dialect,[
      {name:'name',type:'text',value:"x'\\; DELETE FROM t; --\n中文😀"},
      {name:'flag',type:'boolean',value:'true'},
      {name:'nil',type:'null',value:''},
      {name:'v',type:'number',value:'-4.500'},
      {name:'n',type:'number',value:'9001'},
    ]);
    expect(sql).not.toMatch(/DELETE|--|[;\\]|:name/);
    const text="x'\\; DELETE FROM t; --\n中文😀";
    expect(values).toEqual([text,text,true,null,-4.5,9001]);
    expect(sql).not.toMatch(/9001|4\.5/);
    expect(sql.match(dialect==='postgresql'?/\$\d/g:/\?/g)).toHaveLength(6);
    expect(splitSqlStatements(sql)).toHaveLength(1);
    expect(buildExplainStatement(sql,dialect)).toContain('EXPLAIN');
    expect(sqlParameters(formatSqlPro('SELECT :x FROM items WHERE id=:id',dialect),dialect)).toEqual(['x','id']);
  });
  it.each(['', ' 1', 'NaN', 'Infinity', '1e400', '0x20', '1; DELETE', '00', '--1', '0 OR 1'])('does not allow %j as a number', value=>{
    expect(()=>bindParameters('SELECT :n','mysql',[{name:'n',value,type:'number'}])).toThrow();
  });
  it('refuses malformed text, extra arguments, invalid nulls or booleans',()=>{
    for (const row of [
      {name:'x',value:'\0',type:'text'}, {name:'x',value:'\udcff',type:'text'},
      {name:'x',value:'n',type:'null'}, {name:'x',value:'1',type:'boolean'},
      {name:'extra',value:'x',type:'text'}
    ] as const) expect(()=>bindParameters('SELECT :x','mysql',[row])).toThrow();
  });
  it('rejects multi-statement, non-finite or lossy numbers, and mixed placeholder modes',()=>{
    const num=(value='1')=>[{name:'n',type:'number' as const,value}];
    for(const value of ['9007199254740993','12345678901234567.89','0.10000000000000001','0.0000000000000000000002'+'0'.repeat(25)+'1'])
      expect(()=>bindParameters('SELECT :n','mysql',num(value))).toThrow();
    for(const sql of ['SELECT :n; DELETE FROM t','SELECT :n, ?','SELECT ?1, :n','SELECT $abc, :n','SELECT :n, @x'])
      expect(()=>bindParameters(sql,'sqlite',num())).toThrow();
    expect(()=>bindParameters('SELECT :n, $1','postgresql',num())).toThrow();
    expect(()=>bindParameters('SELECT :n, @CB1','mssql',num())).toThrow();
    expect(bindParameters("SELECT ':n;?', :n, :n",'mssql',num()).sql).toMatch(/@cb1.*@cb2/);
    expect(bindParameters('SELECT :n::int, :n','postgresql',num()).sql).toMatch(/\$1\s*::int.*\$2/);
    expect(()=>bindParameters('SELECT '+':s,'.repeat(300)+':s','mysql',[{name:'s',type:'text',value:'x'.repeat(16384)}])).toThrow();
  });
  it('never feeds echoed query text, error or message back into history or AI prompts',()=>{
    const result={results:[{sql:'sensitive',durationMs:5,rowCount:0,rows:[],columns:[],error:'bad sensitive',message:'sensitive'}],totalDurationMs:5,hasError:true};
    const sanitized = hideParameterDetails(result,'SELECT :name');
    expect(JSON.stringify(sanitized)).not.toContain('sensitive');
    expect(sanitized.results[0].sql).toBe('SELECT :name');
    expect(sanitized.results[0].error).toBeTruthy();
  });
});
