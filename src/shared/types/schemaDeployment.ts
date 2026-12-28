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
  kind:'column'|'index'|'table';
  name:string;
  sql:string;
  dependsOn:string[];
}
export interface DeploymentTable {
  mode:SchemaPair['mode'];
  sourceTable:string;
  targetTable:string;
  existingParents?:string[];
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

// Visit dependencies in declaration order, preserving input order between
// unrelated branches. Reuse this order when checking the preview in the UI.
export function deploymentOrder<T extends Pick<DeploymentTable,'mode'|'steps'>>(tables:T[]):T[]|undefined {
  const creates=new Map(tables.filter(t=>t.mode==='create').map(t=>[t.steps[0].id,t]));
  const done=new Set<T>(), visiting=new Set<T>();
  function visit(table:T):boolean {
    if(done.has(table))return true;
    if(visiting.has(table))return false;
    visiting.add(table);
    if(table.mode==='create'){
      for(const id of table.steps[0].dependsOn){
        const parent=creates.get(id);
        if(!parent || !visit(parent))return false;
      }
    }
    visiting.delete(table);
    done.add(table);
    return true;
  }
  return tables.every(visit)?[...done]:undefined;
}
export type DeploymentStatus = 'applied'|'failed'|'rolled-back'|'unknown'|'not-run';
export interface DeploymentResult {
  targetTable:string;
  existingParents?:string[];
  kind:'column'|'index'|'table';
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
