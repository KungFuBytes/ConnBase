import {randomUUID} from 'node:crypto';
import type {WebContents} from 'electron';

type Ticket<T> = {epoch:number; expiresAt:number; value:T; timer:NodeJS.Timeout};

/** One bounded, in-memory collection per window. Never put approvals in persisted workspace state. */
export class WindowTickets<T> {
  private readonly owners = new WeakMap<WebContents, Map<string,Ticket<T>>>();
  constructor(private readonly ttl=300_000, private readonly limit=6) {}

  issue(owner:WebContents,epoch:number,value:T) {
    if (owner.isDestroyed()) throw Error('窗口已关闭。');
    let items = this.owners.get(owner);
    if (!items) {
      items = new Map();
      this.owners.set(owner,items);
      const clear = () => {
        for (const ticket of items!.values()) clearTimeout(ticket.timer);
        items!.clear();
      };
      owner.once('destroyed',clear);
      owner.on('did-navigate',clear);
    }
    if (items.size>=this.limit) this.remove(items,items.keys().next().value!);
    const token=randomUUID(), expiresAt=Date.now()+this.ttl;
    const timer=setTimeout(()=>items!.delete(token),this.ttl).unref();
    items.set(token,{epoch,expiresAt,value,timer});
    return {token,expiresAt};
  }

  private remove(items:Map<string,Ticket<T>>,token:string) {
    clearTimeout(items.get(token)?.timer);
    items.delete(token);
  }

  read(owner:WebContents,epoch:number,token:string,consume=false) {
    const items=this.owners.get(owner);
    const entry=items?.get(token);
    if (!entry || entry.epoch!==epoch || entry.expiresAt<=Date.now() || owner.isDestroyed()) {
      throw Error('预览或记录已失效，请重新预览。');
    }
    if (consume) this.remove(items!,token);
    return entry.value;
  }
}
