export function run({text}){
  const lines=text?text.split(/\r\n|\r|\n/):[]
  return {type:'table',columns:['#','Length'],rows:lines.slice(0,64).map((line,i)=>[i+1,Array.from(line).length])}
}
