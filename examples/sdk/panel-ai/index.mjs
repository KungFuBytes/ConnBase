export function run({text}){
  const values=text.trim().split(/[,\s]+/)
  if(values.length>500 || values.some(x=>!/^\d{1,8}$/.test(x)))throw Error('请提供 1 至 500 个整数毫秒值')
  const sorted=values.map(Number).sort((a,b)=>a-b)
  const n=sorted.length
  const median=(sorted[Math.floor(n/2)]+sorted[Math.ceil(n/2)-1])/2
  return {type:'json',value:{unit:'ms',count:n,median,p95:sorted[Math.ceil(n*0.95)-1],max:sorted[n-1]}}
}
