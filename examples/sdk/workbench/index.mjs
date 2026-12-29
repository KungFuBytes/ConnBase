// Text is untrusted input even if it looks like a snapshot.
export function run({text}) {
  let data;
  try { data=JSON.parse(text); } catch { /* Plain text. */ }
  if(data?.kind!=='rows')return {type:'text',text:'字符数 '+Array.from(text).length};
  const {columns,rows}=data;
  if(!Array.isArray(columns)||!columns.length||columns.length>32||columns.some(c=>typeof c!=='string')||
    !Array.isArray(rows)||rows.length>200||rows.some(row=>!Array.isArray(row)||row.length!==columns.length)){
    throw Error('快照行列不匹配');
  }
  return {type:'table',columns:['列','总行数','NULL 个数','值为 *** 的个数'],
    rows:columns.map((name,i)=>[name,rows.length,rows.filter(row=>row[i]===null).length,
      rows.filter(row=>row[i]==='***').length])};
}
