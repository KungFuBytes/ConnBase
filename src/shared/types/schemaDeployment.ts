import type { TransferTable } from './transfer';

export const schemaTableLimit = 8;
export type SchemaPair = {mode:'alter'|'create'|'reference';source:TransferTable;target:TransferTable};
export type SchemaDeploymentRequest =
  | {action:'preview';requestId:string;pairs:SchemaPair[]}
  | {action:'apply';requestId:string;token:string;selected:string[];confirmTables:string[]}
  | {action:'cancel';requestId:string}
  | {action:'export';reportToken:string};
export interface DeploymentStep {
  id:string;
  kind:'column'|'index'|'table'|'foreign-keys';
  name:string;
  sql:string;
  dependsOn:string[];
}
export interface DeploymentTable {
  mode:SchemaPair['mode'];
  sourceTable:string;
  cycle?:string[];
  targetTable:string;
  existingParents?:string[];
  clockColumns?:{onInsert:string[];onUpdate:string[]};
  steps:DeploymentStep[];
  blocked:string[];
}
export interface DeploymentPlan {
  token:string;
  expiresAt:number;
  production:boolean;
  engine:'mysql'|'postgresql'|'sqlite';
  tables:DeploymentTable[];
}

type OrderedTable=Pick<DeploymentTable,'mode'|'steps'>;
// At most eight tables. Mutual reachability defines the indivisible groups.
// The dependency graph comes from the verified definitions, never from cycle labels.
export function deploymentGroups<T extends OrderedTable>(tables:T[]):T[][]|undefined {
  if (tables.length>schemaTableLimit) return;
  const creates=new Map<string,T>();
  for(const t of tables) if(t.mode==='create'){
    const id=t.steps[0]?.id;
    if(!id || creates.has(id))return;
    creates.set(id,t);
  }
  const deps=new Map<T,T[]>();
  for(const t of tables) {
    const parents:T[]=[];
    if(t.mode==='create') for(const id of t.steps[0].dependsOn) {
      const parent=creates.get(id);
      if(!parent || parent===t || parents.includes(parent))return;
      parents.push(parent);
    }
    deps.set(t,parents);
  }
  const reachable=new Map<T,Set<T>>();
  for(const t of tables){
    const seen=new Set<T>([t]);
    for(const node of seen)for(const next of deps.get(node)!)seen.add(next);
    reachable.set(t,seen);
  }
  const groups:T[][]=[],done=new Set<T>();
  function visit(t:T){
    if(done.has(t))return;
    const group=tables.filter(other=>reachable.get(t)!.has(other) && reachable.get(other)!.has(t));
    for(const member of group)done.add(member);
    for(const member of group)for(const parent of deps.get(member)!)visit(parent);
    groups.push(group);
  }
  tables.forEach(visit);
  return groups;
}

export function deploymentOrder<T extends OrderedTable>(tables:T[]):T[]|undefined {
  return deploymentGroups(tables)?.flat();
}

// The caller first validates cycle membership against the dependency graph.
// For a group, execute all CREATEs (including indexes) before any ALTER.
export function deploymentSteps<T extends OrderedTable & {cycle?:string[]}>(tables:T[]) {
  const result:{table:T;step:DeploymentStep}[]=[];
  for(let i=0;i<tables.length;){
    const block=tables.slice(i,i+(tables[i].cycle?.length||1));
    for(const table of block)for(const step of table.steps)if(step.kind!=='foreign-keys')result.push({table,step});
    for(const table of block)for(const step of table.steps)if(step.kind==='foreign-keys')result.push({table,step});
    i+=block.length;
  }
  return result;
}
export type DeploymentStatus = 'applied'|'failed'|'rolled-back'|'unknown'|'not-run';
export interface DeploymentResult {
  targetTable:string;
  existingParents?:string[];
  kind:'column'|'index'|'table'|'foreign-keys';
  name:string;
  status:DeploymentStatus;
}
export interface DeploymentReport {
  reportToken:string;
  /** Availability of a separate data preview. Does not authorize any writes. */
  transferReady:boolean;
  completedAt:string;
  steps:DeploymentResult[];
  message:string;
}
export type SchemaDeploymentResponse =
  | {kind:'preview';plan:DeploymentPlan}
  | {kind:'report';report:DeploymentReport}
  | {kind:'error';message:string}
  | {kind:'cancel';accepted:boolean}
  | {kind:'export';saved:boolean};
