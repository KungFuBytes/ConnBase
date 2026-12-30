export function run({text}) {
  const input=JSON.parse(text);
  const source=input?.connections?.find(item=>item.role==='source');
  if (input?.kind!=='connections' || !Array.isArray(source?.columns)) throw Error('缺少授权字段');
  return {type:'table',columns:['字段','基础类型','主键'],
    rows:source.columns.map(column=>[column.name,column.type,column.primaryKey?'是':'否'])};
}
