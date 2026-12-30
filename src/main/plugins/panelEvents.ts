import {randomUUID} from 'node:crypto';
import type {EventService,PanelEventBatch,PanelObservation,QueryObservationMode,QueryObservationStatus} from '../../../sdk';
import type {AgentStreamEvent} from '../../shared/types/agent';
import type {QueryExecutionResponse} from '../../shared/types/database';
import type {IoProgress} from '../../shared/types/transfer';

type Details<T> = T extends PanelObservation ? Omit<T,'id'|'tsMs'> : never;
type EventDetails=Details<PanelObservation>;
type Receiver=(data:PanelEventBatch)=>void;
type Listener=(event:PanelObservation)=>void;
type PluginAction='installed'|'enabled'|'disabled'|'removed'|'activated'|'activate_failed'|'stopped';
export interface EventSubscription {
  token:string;
  ack(batch:string):void;
  close():void;
}

const count=(n:unknown):n is number=>Number.isSafeInteger(n) && (n as number)>=0;
const duration=(ms:number)=>Number.isFinite(ms)?Math.min(86_400_000,Math.max(0,Math.round(ms))):0;
const actions:PluginAction[]=['installed','enabled','disabled','removed','activated','activate_failed','stopped'];

/** One acknowledged batch per panel and category. Never await an observer in a host operation. */
export class PanelEvents {
  private sequence=0;
  private sessions=new WeakMap<object,string>();
  private listeners=new Map<EventService,Map<string,Listener>>();

  subscribe(service:EventService,allowed:()=>boolean,send:Receiver):EventSubscription {
    const token=randomUUID();
    const receivers=this.listeners.get(service)??new Map<string,Listener>();
    this.listeners.set(service,receivers);
    const queue:PanelObservation[]=[];
    let skipped=0,flight='',closed=false,scheduled:NodeJS.Immediate|undefined;
    const close=()=>{
      closed=true;
      receivers.delete(token);
      if(scheduled)clearImmediate(scheduled);
      queue.length=0;
    };
    function schedule(){
      if(closed || scheduled || flight || !queue.length)return;
      scheduled=setImmediate(()=>{
        scheduled=undefined;
        try{
          if(closed || !allowed())return close();
          flight=randomUUID();
          const events=queue.splice(0,32);
          const dropped=skipped;
          skipped=0;
          send({type:'connbase.events',service,subscription:token,batch:flight,skipped:dropped,events});
        }catch{close();}
      });
    }
    function receive(event:PanelObservation){
      if(closed)return;
      if(queue.length===128){queue.shift();skipped++;}
      queue.push(event);
      schedule();
    }
    receivers.set(token,receive);
    return {token,close,ack:batch=>{
      if(!flight || batch!==flight || closed)return;
      flight='';
      schedule();
    }};
  }

  // Keep only the subscriptions that existed at the start of this operation.
  private stream(service:EventService){
    const current=this.listeners.get(service);
    if(!current?.size)return;
    const recipients=[...current.keys()];
    return (data:EventDetails)=>{
      const event:PanelObservation={id:++this.sequence,tsMs:Date.now(),...data};
      for(const token of recipients)current.get(token)?.(event);
    };
  }

  connection(action:'opened'|'lost'|'closed'|'failed',session?:object){
    const emit=this.stream('events:connections');
    if(!emit)return;
    if(action==='failed')return emit({kind:'connection.open_failed',payload:{}});
    if(!session || !['opened','lost','closed'].includes(action))return;
    const alias=this.sessions.get(session)??randomUUID();
    this.sessions.set(session,alias);
    const kind=action==='opened'?'connection.opened':action==='lost'?'connection.liveness_lost':'connection.closed';
    emit({kind,payload:{session:alias}});
  }

  async query(mode:QueryObservationMode,signal:AbortSignal|undefined,run:()=>Promise<QueryExecutionResponse>){
    const emit=this.stream('events:queries');
    if(!emit)return run();
    const task=randomUUID(),start=performance.now();
    emit({kind:'query.started',task,payload:{scope:'batch',mode}});
    let status:QueryObservationStatus='error',completedStatements=0,failedStatements=0;
    try{
      const result=await run();
      status=result.hasError?'error':'ok';
      for(const [statementIndex,row] of result.results.entries()){
        const outcome=row.cancelled?'cancelled':row.error?'error':'ok';
        if(outcome==='ok')completedStatements++;
        if(outcome==='error'){
          failedStatements++;
          if(status!=='cancelled')status='error';
        }
        if(outcome==='cancelled')status='cancelled';
        if(row.message)emit({kind:'query.message',task,payload:{statementIndex}});
        emit({kind:'query.finished',task,payload:{scope:'statement',statementIndex,status:outcome,durationMs:duration(row.durationMs)}});
      }
      return result;
    }catch(error){
      if(error instanceof Error && error.name==='AbortError')status='cancelled';
      throw error;
    }finally{
      emit({kind:'query.finished',task,payload:{scope:'batch',status:signal?.aborted?'cancelled':status,
        durationMs:duration(performance.now()-start),completedStatements,failedStatements}});
    }
  }

  transfer(){
    const emit=this.stream('events:transfers');
    if(!emit)return;
    const task=randomUUID();
    return (phase:IoProgress['phase'],rows:number,total?:number,tableIndex?:number)=>{
      if(!['preview','write','commit','export'].includes(phase) || !count(rows))return;
      emit({kind:'transfer.progress',task,payload:{phase,rows,...(count(total)&&{total}),...(count(tableIndex)&&{tableIndex})}});
    };
  }

  agent(){
    const emit=this.stream('events:ai');
    if(!emit)return ()=>{};
    const task=randomUUID();
    let done=false;
    emit({kind:'ai.started',task,payload:{}});
    return (event:Pick<AgentStreamEvent,'type'>)=>{
      if(done)return;
      switch(event.type){
        case 'tool-start':return emit({kind:'ai.tool_started',task,payload:{}});
        case 'tool-approval':return emit({kind:'ai.approval_required',task,payload:{}});
        case 'tool-end':return emit({kind:'ai.tool_finished',task,payload:{}});
        case 'done':done=true;return emit({kind:'ai.finished',task,payload:{}});
        case 'error':done=true;return emit({kind:'ai.error',task,payload:{}});
      }
    };
  }

  plugin(action:PluginAction){
    if(actions.includes(action))this.stream('events:plugins')?.({kind:'plugin.'+action as `plugin.${PluginAction}`,payload:{}});
  }
}
