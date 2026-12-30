export function run({text}) {
  const request = JSON.parse(text)
  if (request.kind !== 'connections' || request.connections.length !== 1 ||
      request.connections[0].role !== 'source') throw Error('请先授权样本')
  const values = request.connections[0].rows.flat().filter(Number.isFinite)
  if (request.action === 'above') {
    const {threshold} = request.arguments
    if (!Number.isFinite(threshold)) throw Error('阈值必须是数字')
    return {type:'json',value:{count:values.filter(value=>value>threshold).length}}
  }
  if (request.action !== undefined && request.action !== 'summary') throw Error('未知动作')
  const sum = values.reduce((total,value)=>total+value,0)
  if (!Number.isFinite(sum)) throw Error('数值之和超出范围')
  return {type:'json',value:{count:values.length,sum}}
}
