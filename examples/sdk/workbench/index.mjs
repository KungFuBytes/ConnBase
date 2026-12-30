// Text is untrusted input even if it looks like a snapshot.
export function run({text,view}) {
  if(view?.slot==='task'){
    const data=JSON.parse(text);
    const match=data?.result?.type==='text' && typeof data.result.text==='string' &&
      /^(字符数|文本行数) ([0-9]{1,6})$/.exec(data.result.text);
    if(view.id!=='report'||data.kind!=='task'||data.source!=='example.cell-stats'||!match){
      throw Error('需要内容统计的文本输出');
    }
    return {type:'table',columns:['统计项','数量'],rows:[[match[1],Number(match[2])]]};
  }
  if(view?.slot!=='result'){
    if(view?.id==='lines')return {type:'text',text:'文本行数 '+(text?text.split(/\r\n|\r|\n/).length:0)};
    return {type:'text',text:'字符数 '+Array.from(text).length};
  }
  const data=JSON.parse(text);
  if(data?.kind!=='rows')throw Error('需要授权的行快照');
  const {columns,rows}=data;
  if(!Array.isArray(columns)||!columns.length||columns.length>32||columns.some(c=>typeof c!=='string')||
    !Array.isArray(rows)||rows.length>200||rows.some(row=>!Array.isArray(row)||row.length!==columns.length)){
    throw Error('快照行列不匹配');
  }
  if(view.id==='size')return {type:'text',text:rows.length+' 行，'+columns.length+' 列'};
  return {type:'table',columns:['列','总行数','NULL 个数','值为 *** 的个数'],
    rows:columns.map((name,i)=>[name,rows.length,rows.filter(row=>row[i]===null).length,
      rows.filter(row=>row[i]==='***').length])};
}
