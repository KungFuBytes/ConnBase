export function run({text}) {
  const {source,indent}=JSON.parse(text)
  if (typeof source !== 'string' || ![2,4].includes(indent)) throw Error('Invalid input')
  return {type:'text',text:JSON.stringify(JSON.parse(source),null,indent)}
}
