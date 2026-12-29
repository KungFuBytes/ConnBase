// Only invalidations travel between panels. Each panel rechecks the current grants in the main process.
const listeners=new Set<(id:string)=>void>();

export function onBindingChange(listener:(id:string)=>void) {
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}

export function invalidateBindings(id:string) {
  for(const listener of listeners)listener(id);
}
