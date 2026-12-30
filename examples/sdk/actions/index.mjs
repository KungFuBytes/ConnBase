function summary(samples,unit){
  const total=samples.reduce((sum,n)=>sum+n,0)
  return {count:samples.length,average:total/samples.length,max:Math.max(...samples),unit}
}

export function run({text,action,arguments:args}){
  if(action==='summary')return {type:'json',value:summary(args.samples,args.unit)}
  if(action==='exceed'){
    const {threshold,operator}=args.rule
    return {type:'json',value:args.samples.filter(n=>operator==='gt'?n>threshold:n>=threshold)}
  }
  if(action!==undefined)throw Error('未声明的动作')
  const input=text.split(',').map(x=>x.trim())
  if(input.length>500 || input.some(x=>!x || !Number.isFinite(Number(x)) || Number(x)<0 || Number(x)>1e9)){
    return {type:'text',text:'请输入 1 至 500 个非负毫秒值，用逗号分隔，每项最多十亿。'}
  }
  return {type:'json',value:summary(input.map(Number),'ms')}
}
