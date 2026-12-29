// The text-only action formats a proposed display name. It cannot open an editor.
export function run({text}){
  return {type:'text',text:Array.from(text.trim().replace(/\s+/g,' ')).slice(0,128).join('')}
}
