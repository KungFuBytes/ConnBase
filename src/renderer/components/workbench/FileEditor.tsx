import React,{useState} from 'react';
import type {VirtualEntry} from '../../../../sdk';
import {type FileViewCommand,type FileViewResponse,virtualFileLimit,validEntryName} from '../../../shared/utils/virtualFiles';
import {Alert,Button,Dialog,DialogBody,DialogFooter,Field,Input,Textarea} from '../../design-system';

type Preview=Extract<FileViewResponse,{type:'preview'}>;
export type FileAction=
  | {kind:'new'|'mkdir'}
  | {kind:'read';preview:Preview}
  | {kind:'delete'|'rename';entry:VirtualEntry};

function unpack(content:Preview['content']){
  const mime=content.contentType?.toLowerCase()??'';
  if(!content.truncated && /^image\/(png|jpeg|gif|webp)$/.test(mime))
    return {image:'data:'+mime+';base64,'+content.dataBase64};
  try{
    const bytes=Uint8Array.from(atob(content.dataBase64),c=>c.charCodeAt(0));
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes,{stream:content.truncated});
    if(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))return {text};
  }catch{/* Binary data must never become editable replacement characters. */}
  return {};
}

function encode(text:string){
  const bytes=new TextEncoder().encode(text);
  if(bytes.length>virtualFileLimit)throw Error('UTF-8 内容超过 4 MiB，请缩短后重试。');
  const chunks:string[]=[];
  for(let i=0;i<bytes.length;i+=8192)chunks.push(String.fromCharCode(...bytes.subarray(i,i+8192)));
  return btoa(chunks.join(''));
}

export function FileEditor({action,entries,writable,canDelete,busy,error,close,execute}:{
  action:FileAction;entries:VirtualEntry[];writable:boolean;canDelete:boolean;busy:boolean;
  error:string;close:()=>void;execute:(command:FileViewCommand)=>void;
}){
  const {kind}=action;
  const original='entry' in action?action.entry:undefined;
  const preview=action.kind==='read'?action.preview:undefined;
  const [decoded]=useState<{text?:string;image?:string}>(()=>preview?unpack(preview.content):{});
  const [text,setText]=useState(decoded.text??'');
  const [name,setName]=useState(preview?.name??original?.name??'');
  const [extra,setExtra]=useState(false);
  const [problem,setProblem]=useState('');
  const [discard,setDiscard]=useState(false);
  const target=entries.find(e=>e.name===name);
  const nameInput=kind==='new'||kind==='mkdir'||kind==='rename';
  const replace=!!(kind==='rename' && target && target!==original && original?.kind==='file' && target.kind==='file' && canDelete);
  const truncated=!!preview?.content.truncated;
  const editable=kind==='new' || (writable && !truncated && decoded.text!==undefined);
  const dirty=text!==(decoded.text??'') || (nameInput && name!==(original?.name??''));
  const cancel=()=>{if(!busy){if(dirty&&!discard)setDiscard(true);else close();}};
  const label={read:'保存修改',new:'创建文件',mkdir:'创建目录',rename:'重命名',delete:'删除'}[kind];
  const submit=()=>{
    setProblem('');
    if(!validEntryName(name))return setProblem('请输入单个名称，不能包含斜杠、控制字符或首尾空白。');
    if(nameInput && target && !(replace && extra))return setProblem('名称已存在，请换一个名称。');
    try{
      if(action.kind==='rename')execute({op:'rename',name:action.entry.name,target:name,overwrite:replace&&extra});
      else if(action.kind==='delete')execute({op:'delete',name,recursive:extra});
      else if(kind==='mkdir')execute({op:'mkdir',name});
      else if(editable){
        const crlf=decoded.text?.includes('\r\n') && !decoded.text.replaceAll('\r\n','').match(/[\r\n]/);
        const value=crlf?text.replace(/\r?\n/g,'\r\n'):text;
        execute({op:'write',name,dataBase64:encode(value),create:kind==='new'});
      }
    }catch(e){setProblem((e as Error).message);}
  };
  return <Dialog open title={kind==='read'?<span className="break-all">{name}</span>:label}
    description={original?<span className="break-all">{original.name}</span>:preview?.content.contentType}
    width={kind==='read'||kind==='new'?750:460} onClose={cancel}>
    <DialogBody>
      {nameInput && <Field label={kind==='rename'?'新名称':'名称'}>
        <Input value={name} disabled={busy} maxLength={255} onChange={e=>{setName(e.target.value);setProblem('');setExtra(false);}}/>
      </Field>}
      {replace && <label className="cbui-row"><input type="checkbox" checked={extra} disabled={busy}
        onChange={e=>setExtra(e.target.checked)}/>覆盖已有的同名文件</label>}
      {kind==='delete' && original?.kind==='directory' && <label className="cbui-row"><input type="checkbox"
        checked={extra} disabled={busy} onChange={e=>setExtra(e.target.checked)}/>递归删除目录和所有内容</label>}
      {truncated && <Alert tone="warning">文件内容不完整，仅支持预览。</Alert>}
      {(editable || decoded.text!==undefined) && <Field label={editable?'文件内容':'文本预览'}>
        <Textarea mono rows={14} spellCheck={false} readOnly={!editable || busy} value={text}
          onChange={e=>setText(e.target.value)} style={{maxHeight:'48vh',minHeight:110,resize:'vertical'}}/>
      </Field>}
      {decoded.image && <img src={decoded.image} alt={name} className="max-h-[48vh] max-w-full object-contain mx-auto"/>}
      {preview && !decoded.image && decoded.text===undefined && <Alert>当前文件无法以文本或图片预览。</Alert>}
      {(problem||error) && <Alert tone="danger">{problem||error}</Alert>}
      {discard && <Alert tone="warning">关闭会放弃未保存的修改。</Alert>}
    </DialogBody>
    <DialogFooter>
      {discard?<><Button onClick={()=>setDiscard(false)}>继续编辑</Button>
        <Button variant="danger" onClick={close}>放弃修改</Button></>:<>
        <Button onClick={cancel} disabled={busy}>{kind==='read'&&!dirty?'关闭':'取消'}</Button>
        {(kind!=='read'||editable) && <Button busy={busy} variant={kind==='delete'?'danger':'primary'} onClick={submit}
          disabled={kind==='read'&&!dirty || (nameInput && !name) || (replace && !extra)}>{label}</Button>}
      </>}
    </DialogFooter>
  </Dialog>;
}
