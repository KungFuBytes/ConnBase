export function run({text}) {
  const input=JSON.parse(text);
  const source=input.connections?.[0];
  if(input.kind!=='connections' || source?.role!=='routine' || !source.routine ||
    Object.keys(source).some(k=>!['role','driver','capabilities','readOnly','routine'].includes(k))) {
    throw Error('请选择并授权一项函数或存储过程。');
  }
  const r=source.routine;
  if(Object.keys(r).some(k=>!['database','schema','packageName','type','name','signature'].includes(k))) {
    throw Error('例程标识包含未知字段。');
  }
  return {
    type:'table',columns:['数据库','Schema','包','类型','名称','参数类型'],
    rows:[[r.database,r.schema??'—',r.packageName??'—',r.type==='function'?'函数':'存储过程',r.name,r.signature??'—']],
  };
}
