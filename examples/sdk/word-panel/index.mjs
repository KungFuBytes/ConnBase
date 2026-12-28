export function run({text}) {
  return {type:'json',value:{
    words:text.trim() ? text.trim().split(/\s+/u).length : 0,
    characters:[...text].length,
    lines:text.split(/\r?\n/).filter(row=>row.trim()).length
  }}
}
