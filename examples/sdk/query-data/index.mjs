export function run({text}) {
  const hint = {type:'text',text:'请在未筛选的表格中打开工具快照，选择实时只读查询和一个字段。'};
  let input;
  try { input=JSON.parse(text); } catch { return hint; }
  if (input?.kind!=='queryData' || input.columns?.length!==1 || input.columns[0]!=='c1') return hint;
  if (input.phase==='plan') {
    const limit=Math.min(input.maxRows,10);
    return {type:'json',value:{queryData:'SELECT c1 FROM current_table WHERE c1 IS NOT NULL ORDER BY c1 DESC LIMIT '+limit}};
  }
  if (input.phase==='result' && Array.isArray(input.rows)) {
    return {type:'table',columns:['抽样原值'],rows:input.rows};
  }
  return hint;
}
