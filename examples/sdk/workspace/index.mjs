export function run({text,view}){
  if(view?.id==='lines')return {type:'text',text:'行数 '+(text?text.split(/\r\n|\r|\n/).length:0)}
  return {type:'text',text:'字符数 '+Array.from(text).length}
}
