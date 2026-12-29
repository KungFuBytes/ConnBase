import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Profile, WebGrant } from './profile';

const idleMs=600_000;
type Session={grant:WebGrant;lastRead:number;life:AbortController};

/** Login credentials are never accepted as read credentials. Sessions live in this process only. */
export class WebSessions {
  private readonly sessions=new Map<string,Session>();
  constructor(private readonly profile:Pick<Profile,'currentWebGrants'>) {}

  private async refresh() {
    try {
      const grants=await this.profile.currentWebGrants();
      const now=Date.now();
      const valid=grants.filter(g=>Date.parse(g.expiresAt)>now);
      const revisions=new Map(valid.map(g=>[g.id,JSON.stringify(g)]));
      for (const [key,s] of this.sessions) {
        if (now-s.lastRead>=idleMs || revisions.get(s.grant.id)!==JSON.stringify(s.grant)) {
          this.logout(key);
        }
      }
      return valid;
    } catch {
      // Never keep a last-known-good authorization after a missing or unreadable policy.
      this.close();
      return undefined;
    }
  }

  /** Validate the current policy without opening connections or extending idle sessions. */
  async ready(){ return (await this.refresh())!==undefined; }

  async login(token:string) {
    if (!/^[a-zA-Z0-9_-]{32,256}$/.test(token)) return;
    const digest=createHash('sha256').update(token).digest();
    const grant=(await this.refresh())?.find(g=>timingSafeEqual(Buffer.from(g.tokenSha256,'hex'),digest));
    if (!grant || this.sessions.size>=128) return;
    const session=randomBytes(32).toString('base64url');
    this.sessions.set(session,{grant,lastRead:Date.now(),life:new AbortController()});
    return {session,sync:!!grant.sync,expiresAt:grant.expiresAt};
  }

  async check(key:string,touch=false) {
    if (!this.sessions.has(key)) return;
    await this.refresh();
    const session=this.sessions.get(key);
    if (session && touch) session.lastRead=Date.now();
    return session?.grant;
  }

  async read<T>(key:string,query:(grant:WebGrant)=>Promise<T>) {
    const grant=await this.check(key,true);
    if (!grant) return;
    const result=await query(grant);
    if (await this.check(key)===grant) return result;
  }

  signal(key:string) { return this.sessions.get(key)?.life.signal; }

  logout(key:string) {
    const entry=this.sessions.get(key);
    this.sessions.delete(key);
    entry?.life.abort();
  }

  close() { for(const key of this.sessions.keys())this.logout(key); }
}
