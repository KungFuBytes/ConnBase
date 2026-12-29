import type {ConnectionConfig,DriverAction,DriverActionRequest,DriverActionResponse,DriverValue} from '../../shared/types/connection';
import type {ConnectorPlugin} from '../../shared/plugins/catalog';
import type {DriverProfile} from '../../shared/types/localTools';
import {actionVisible,credentialField,driverForm} from '../../shared/utils/driverFields';
import {containsCredential} from './connectionDiagnosis';

function record(v:unknown):v is Record<string,unknown>{
  return !!v && typeof v==='object' && !Array.isArray(v) &&
    (Object.getPrototypeOf(v)===Object.prototype || Object.getPrototypeOf(v)===null);
}
export function formActionFor(plugin:ConnectorPlugin,request:DriverActionRequest) {
  const action=plugin.profile.actions?.find(a=>a.id===request?.id);
  if(!record(request) || Object.keys(request).length!==4 || request.version!==plugin.version ||
    typeof request.requestId!=='string' || !/^[a-zA-Z0-9-]{1,80}$/.test(request.requestId) ||
    (request.mode!=='create' && request.mode!=='edit') || !action || !actionVisible(action,request.mode))
    throw Error('连接器表单操作已变化，请重新打开连接。');
  return action;
}

/** Never forward driver exceptions, unreviewed fields or credential values to the form. */
export function actionResponse(raw:unknown,action:DriverAction,profile:DriverProfile,config:ConnectionConfig):DriverActionResponse {
  const invalid=()=>{throw Error('未能验证连接器返回的参数。');};
  if(!record(raw) || raw.success!==true ||
    Object.keys(raw).some(k=>!['success','message','fieldValues'].includes(k)))return invalid();
  const {message,fieldValues={}}=raw;
  if(message!==undefined && (typeof message!=='string' || !message.trim() || message.length>160 ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(message) || containsCredential(message,config)))return invalid();
  if(!record(fieldValues) || Object.keys(fieldValues).length>action.writes.length)return invalid();
  const before=driverForm(profile.fields,config);
  const changes:Record<string,DriverValue>={};
  for(const [key,v] of Object.entries(fieldValues)){
    if(!action.writes.includes(key) || !before.visible.some(f=>f.key===key && !credentialField(f)) ||
      (typeof v!=='string' && typeof v!=='number' && typeof v!=='boolean') ||
      (typeof v==='string' && v.length>4096) || containsCredential(String(v),config))return invalid();
    changes[key]=v;
  }
  const after=driverForm(profile.fields,{...config,driverOptions:{...config.driverOptions,...changes}});
  if(after.invalid || Object.keys(changes).some(k=>!Object.hasOwn(after.values.driverOptions??{},k)) ||
    Buffer.byteLength(JSON.stringify(changes))>16384)return invalid();
  return {success:true,...(message!==undefined && {message}),...(Object.keys(changes).length>0 && {fieldValues:changes})};
}
