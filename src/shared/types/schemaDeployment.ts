import type { TransferTable } from './transfer';

export const schemaTableLimit = 8;
export type SchemaPair = {mode:'alter'|'create';source:TransferTable;target:TransferTable};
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
export type DeploymentStatus = 'applied'|'failed'|'rolled-back'|'unknown'|'not-run';
export interface DeploymentResult {
  targetTable:string;
  kind:'column'|'index'|'table';
  name:string;
  status:DeploymentStatus;
}
export interface DeploymentReport {
  reportToken:string;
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
