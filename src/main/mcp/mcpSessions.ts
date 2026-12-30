import { randomUUID } from 'node:crypto';

type Id = number | string;
type Session = { owner:string; lastSeen: number; calls: Map<Id, AbortController> };
const MAX_SESSIONS = 128;
const MAX_CALLS = 128;
const IDLE_MS = 30 * 60_000;

export function requestId(value: unknown): value is Id {
  return typeof value === 'string' ? value.length > 0 && value.length <= 256 : Number.isSafeInteger(value);
}

/** A JSON-RPC id only identifies a call within the client that issued it. */
export class McpSessions {
  private readonly clients = new Map<string, Session>();
  private readonly active = new Map<AbortController,string>();

  open(owner:string): string | undefined {
    const now = Date.now();
    for (const [id, client] of this.clients) {
      if (!client.calls.size && now - client.lastSeen >= IDLE_MS) this.clients.delete(id);
    }
    if (this.clients.size >= MAX_SESSIONS) return;
    const id = randomUUID();
    this.clients.set(id, { owner, lastSeen: now, calls: new Map() });
    return id;
  }

  find(id: string, owner:string): Session | undefined {
    const client = this.clients.get(id);
    if (!client || client.owner!==owner) return;
    const now = Date.now();
    if (!client.calls.size && now - client.lastSeen >= IDLE_MS) {
      this.clients.delete(id);
      return;
    }
    client.lastSeen = now;
    return client;
  }

  close(id: string,owner:string) {
    const client = this.clients.get(id);
    if(client?.owner!==owner)return;
    this.clients.delete(id);
    for (const controller of client?.calls.values() ?? []) controller.abort();
  }

  reset(owner?:string) {
    for(const [id,session] of this.clients)if(!owner || session.owner===owner)this.clients.delete(id);
    for(const [controller,client] of this.active)if(!owner || client===owner){
      controller.abort();
      this.active.delete(controller);
    }
  }

  begin(client: Session | undefined, id: Id,owner:string) {
    if(client && client.owner!==owner)return;
    if (client?.calls.has(id) || this.active.size >= MAX_CALLS) return;
    const controller = new AbortController();
    this.active.set(controller,owner);
    client?.calls.set(id, controller);
    return {
      controller,
      release: () => {
        this.active.delete(controller);
        if (client?.calls.get(id) === controller) {
          client.calls.delete(id);
          client.lastSeen = Date.now();
        }
      },
    };
  }
}
