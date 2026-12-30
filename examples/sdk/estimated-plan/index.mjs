export function run({text}) {
  const input=JSON.parse(text);
  if(input.kind==='planRequest' && input.role==='planner'){
    if(!input.text.trim())throw Error('请输入要估算的 SELECT 或 WITH 查询');
    return {type:'json',value:{mode:'estimated',sql:input.text,timeoutMs:Math.min(input.limits.maxTimeoutMs,10000)}};
  }
  const plan=input.connections?.find(item=>item.role==='planner')?.plan;
  if(input.kind!=='connections' || plan?.mode!=='estimated')throw Error('缺少预计执行计划');
  if(plan.truncated)return {type:'json',value:{notice:'计划过长，仅显示部分内容',...plan}};
  if(plan.format==='text')return {type:'text',text:plan.rawPlan};
  return {type:'table',columns:plan.rawPlan.columns,rows:plan.rawPlan.rows};
}
