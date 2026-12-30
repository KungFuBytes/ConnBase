interface BridgeFile {port:number;cliToken:string;pid:number;updatedAt:string}

export function isBridgeFile(input:unknown): input is BridgeFile {
  if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).length!==4)return false;
  const {port,cliToken,pid,updatedAt}=input as BridgeFile;
  return Number.isInteger(port) && port>=1 && port<=65535 &&
    typeof cliToken==='string' && /^[a-f0-9]{64}$/.test(cliToken) &&
    Number.isSafeInteger(pid) && pid>0 &&
    typeof updatedAt==='string' && Number.isFinite(Date.parse(updatedAt)) &&
    new Date(updatedAt).toISOString()===updatedAt;
}
