import {lengths} from './lengths.js'
export function render(target,text){
  const values=lengths(text),max=Math.max(1,...values)
  target.replaceChildren()
  values.forEach((n,i)=>{
    const row=document.createElement('div'),track=document.createElement('span')
    const bar=document.createElement('i'),label=document.createElement('strong')
    bar.style.width=(100*n/max)+'%'
    track.append(bar)
    label.textContent=n
    row.append(String(i+1),track,label)
    target.append(row)
  })
  return values.length
}
