export function lengths(text){
  if(!text)return []
  return text.split(/\r\n|\r|\n/).slice(0,64).map(line=>Array.from(line).length)
}
