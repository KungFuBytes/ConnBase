// RESP PING with one bulk string. The host owns the connection.
const hex = s => [...s].map(c => c.charCodeAt(0).toString(16).padStart(2,'0')).join('')
export function run({phase,text}) {
  if (phase === 'encode') {
    if (!/^[ -~]{1,512}$/.test(text)) throw Error('Expected printable ASCII')
    const packet = '*2\r\n$4\r\nPING\r\n$' + text.length + '\r\n' + text + '\r\n'
    // Response is a RESP bulk string with a known length.
    return {type:'json',value:{hex:hex(packet), length:('$'+text.length+'\r\n'+text+'\r\n').length}}
  }
  const raw=text.match(/../g).map(byte=>String.fromCharCode(parseInt(byte,16))).join('')
  const match=/^\$(\d+)\r\n([ -~]*)\r\n$/.exec(raw)
  if (!match || Number(match[1])!==match[2].length) throw Error('Invalid reply')
  return {type:'text',text:match[2]}
}
