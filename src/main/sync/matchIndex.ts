import {createHash,randomUUID} from 'node:crypto';

// A shared name is never sufficient to select a target. Compare the complete portable record.
// Returning an unchanged copy on the next restore prevents duplicate rows and duplicate SQL.
export function matchIndex(rows:{id:string;name:string;value:unknown}[]){
  // Two local profiles can differ only by non-portable fields (passwords or file paths).
  // Each existing row may satisfy at most one incoming row.
  const names=new Map<string,Map<string,string[]>>();
  const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  function add(name:string,id:string,digest:string){
    if(!names.has(name))names.set(name,new Map());
    const contents=names.get(name)!;
    if(!contents.has(digest))contents.set(digest,[]);
    contents.get(digest)!.push(id);
  }
  for(const row of rows.slice().reverse())add(row.name,row.id,hash(row.value));
  return (original:string,value:unknown,eligible?:(id:string)=>boolean)=>{
    const digest=hash(value);
    let name=original;
    for(let n=1;names.has(name);n++){
      const ids=names.get(name)!.get(digest);
      let index=(ids?.length??0)-1;
      while(index>=0&&eligible&&!eligible(ids![index]))index--;
      const known=index>=0?ids!.splice(index,1)[0]:undefined;
      if(known)return {id:known,name,fresh:false};
      name=original+' (同步副本 '+n+')';
    }
    const id=randomUUID();
    names.set(name,new Map());
    return {id,name,fresh:true};
  };
}
