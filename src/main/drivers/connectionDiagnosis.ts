import type { ConnectionConfig, ConnectionDiagnostic, ConnectionStep } from '../../shared/types/connection';

type Failure = { message: string; diagnostic: ConnectionDiagnostic };
export function networkFault(code?:string){
  switch(code){
    case 'TUNNEL_AUTH':return 'HTTP 隧道认证失败，请核对隧道令牌。';
    case 'TUNNEL_TARGET':return 'HTTP 隧道未接通指定目标，请核对获准的主机和端口。';
    case 'TUNNEL_TIMEOUT':return 'HTTP 隧道建立超时，请检查服务及其到目标的网络。';
    case 'TUNNEL_BUSY':return 'HTTP 隧道服务繁忙，请稍后重试。';
    case 'TUNNEL_CLOSED':return 'HTTP 隧道已关闭，请重新连接。';
    case 'TUNNEL_PROTOCOL':return '无法建立 HTTP 隧道，请核对 HTTPS 地址、证书和 HTTP/2 支持。';
    case 'PROXY_TARGET':return '代理无法连接指定目标，请核对主机、端口和转发权限。';
    case 'PROXY_AUTH':return '代理拒绝了指定的认证方式或凭据。';
    case 'PROXY_TIMEOUT':return '代理握手超时，请检查网络路径和代理服务。';
    case 'PROXY_CLOSED':case 'PROXY_PROTOCOL':return '无法与代理建立连接，请核对类型、地址和端口。';
    case 'SSH_HOST_CHANGED':return 'SSH 主机指纹已变化，请重新核对后更新配置。';
    case 'SSH_AUTH':case 'SSH_KEY':return 'SSH 登录失败，请检查认证方式、凭据或私钥。';
  }
}

const codeSet = new Set([
  'SSH_LISTENER','SSH_PORT_BUSY','SSH_BIND','SSH_LAN_ADDRESS','SSH_LAN_DECLINED',
  'PROXY_TARGET','PROXY_AUTH','PROXY_TIMEOUT','PROXY_CLOSED','PROXY_PROTOCOL',
  'TUNNEL_AUTH','TUNNEL_TARGET','TUNNEL_TIMEOUT','TUNNEL_BUSY','TUNNEL_CLOSED','TUNNEL_PROTOCOL',
  'PROTOCOL_CONNECTION_LOST','ECONNRESET','EPIPE','ECONNREFUSED','EHOSTUNREACH','ENETUNREACH',
  'ETIMEDOUT','ERR_SOCKET_CONNECTION_TIMEOUT','ENOTFOUND','EAI_AGAIN','ER_ACCESS_DENIED_ERROR',
  'ER_DBACCESS_DENIED_ERROR','ER_BAD_DB_ERROR','ER_CON_COUNT_ERROR','HANDSHAKE_SSL_ERROR',
  'ERR_TLS_CERT_ALTNAME_INVALID','CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN','DEPTH_ZERO_SELF_SIGNED_CERT','SSH_TRUST_REQUIRED','SSH_HOST_CHANGED',
  'SSH_KEY','SSH_AUTH','SSH_FORWARD','SSH_CLOSED','SSH_TIMEOUT','SSH_ERROR','TLS_FILE',
  'ER_SECURE_TRANSPORT_REQUIRED','ER_NOT_SUPPORTED_AUTH_MODE','PUBLIC_KEY_RETRIEVAL_DISABLED',
  'PROTOCOL_SEQUENCE_TIMEOUT','CONNECT_TIMEOUT','ERR_INVALID_ARG_TYPE',
]);

// Ping results are arbitrary server-controlled data. Only display a bounded version line,
// and never echo credentials even if an adapter accidentally returns one as a banner.
export function safeServerVersion(version: unknown, config: ConnectionConfig): string | undefined {
  if (typeof version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9 ._()+/~,-]{0,159}$/.test(version)) return;
  if(!containsCredential(version,config))return version;
}

export function containsCredential(value:string,config:ConnectionConfig) {
  const { ssh, ssl } = config;
  const secrets = [config.password, config.apiKey, config.uri, config.sshPrivateKey, config.sshPassphrase,
    config.sshPrivateKeyPath, ssh.password, ssh.privateKey, ssh.privateKeyPath, ssh.passphrase,
    ssl.keyPath, ssl.certPath, ssl.caPath, ...Object.values(config.driverSecrets??{})];
  // MongoDB multi-host connection strings are not necessarily valid WHATWG URLs.
  const login = config.uri?.trim().match(/^[^:/]+:\/\/([^/@]*)@/)?.[1];
  if (login) {
    try { secrets.push(...login.split(':').map(value => decodeURIComponent(value))); }
    catch { return true; }
  }
  return secrets.some(secret=>secret && value.includes(secret));
}

// Return only known diagnostics. Driver messages often contain names, addresses, keys or SQL.
export function connectionFailure(error:unknown, step:ConnectionStep, config:ConnectionConfig): Failure {
  const err=(error || {}) as {code?:string; errno?:number; message?:string; fingerprint?:string; receivedGreeting?:boolean; tcpConnected?:boolean};
  const detail=typeof err.message === 'string' ? err.message : '';
  const code=codeSet.has(err.code??'') ? err.code! : 'UNCLASSIFIED';
  const fail=(stage:ConnectionDiagnostic['stage'],message:string,hint:string,safeCode=code): Failure=>({
    message,diagnostic:{stage,code:safeCode,hint},
  });
  if(code==='SSH_PORT_BUSY')return fail('forward','指定的本地端口已被占用。','请关闭占用端口的程序、换一个端口或留空自动分配。');
  if(code==='SSH_BIND')return fail('forward','无法监听指定的地址或端口。','请检查网卡地址、端口和系统权限。');
  if(code==='SSH_LAN_ADDRESS')return fail('forward','局域网地址不可用。','请选择当前网卡，并填写同一子网内另一台设备的 IPv4 地址。');
  if(code==='SSH_LAN_DECLINED')return fail('forward','本次局域网转发未获确认。','请重新连接并核对设备，或关闭局域网转发。');
  if(code==='SSH_LISTENER')return fail('forward','SSH 端口设置无效。','请检查最后一跳、固定端口和获准设备地址。');
  if(code.startsWith('PROXY_'))return fail('route','代理连接失败。',networkFault(code)!);
  if(code.startsWith('TUNNEL_'))return fail('route','HTTP 隧道连接失败。',networkFault(code)!);
  if(step==='route' && !code.startsWith('SSH_'))
    return fail('route','网络路由不可用。','请核对路由顺序、环境和配置版本。');
  if(step==='connect'){
    if(err.code==='INPUT_REQUIRED')return fail(step,'连接器需要桌面交互验证。','请在桌面工作台手动连接。',err.code);
    if(err.code==='INPUT_CANCELLED')return fail(step,'已取消连接验证。','需要连接时请重新发起。',err.code);
    if(err.code==='INPUT_TIMEOUT')return fail(step,'连接验证超时。','请重试并在提示时间内完成验证。',err.code);
    if(err.code==='INPUT_INVALID')return fail(step,'连接验证请求或回答无效。','请核对输入和连接器版本。',err.code);
  }
  if(step==='plugin'){
    if(err.code==='DRIVER_FILE')return fail(step,'连接器所需的本机文件不可用。','请检查文件是否已移动或无读取权限，编辑连接后重新选择。','DRIVER_FILE');
    if (/SSH 隧道/.test(detail)) return fail(step,'SSH 隧道连接器不可用。','请在扩展中心安装并启用一个支持 SSH 隧道的连接器。','PLUGIN_UNAVAILABLE');
    if (/快照缺失|签名无效/.test(detail)) return fail(step,'连接器文件缺失或签名无效。','请从扩展中心重新安装受信任的连接器。','PLUGIN_UNAVAILABLE');
    if(/安全停用|已停用|停用此/.test(detail)) return fail(step,'该插件版本已停用。','请到扩展中心检查版本状态或安装可用版本。','PLUGIN_DISABLED');
    return fail(step,'当前连接器不可用。','检查插件来源和启用状态，再在编辑连接中重新选择。','PLUGIN_UNAVAILABLE');
  }
  if (step==='ssh' && config.ssh.enabled && !config.ssh.hostFingerprint &&
      code==='SSH_TRUST_REQUIRED' && typeof err.fingerprint==='string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(err.fingerprint)) {
    const result=fail('ssh','首次连接此跳板机，请核对主机指纹。','请与服务器管理方提供的 SHA256 指纹比对。一致后再继续，当前尚未发送登录凭据。');
    result.diagnostic.fingerprint=err.fingerprint;
    return result;
  }
  if (code==='SSH_HOST_CHANGED') return fail('ssh','跳板机指纹已变化，连接已阻止。','请核实主机身份。确认服务器已更换密钥后，在 SSH 隧道页清除旧指纹并重新核对。');
  if (code==='SSH_AUTH') return fail('ssh','跳板机认证失败。','检查 SSH 用户名、认证方式和凭据。');
  if (code==='SSH_KEY') return fail('ssh','无法读取或解析跳板机私钥。','检查私钥文件路径、格式和口令。');
  if (code==='SSH_FORWARD') return fail('forward','SSH 跳板机未能转发到数据库。','请确认跳板机允许端口转发，且能访问数据库主机和端口。');
  if (code==='SSH_CLOSED') return fail('ssh','SSH 隧道已中断。','检查跳板机状态与网络后重新连接。');
  if (code==='ENOTFOUND'||code==='EAI_AGAIN') return fail('dns',step==='ssh'?'无法解析跳板机域名。':'无法解析数据库域名。','确认主机名和 DNS。内网域名可通过能解析该地址的 SSH 跳板机连接。');
  if (step==='ssh') return fail('ssh',code==='SSH_TIMEOUT'?'SSH 跳板机连接超时。':'无法连接 SSH 跳板机。','请检查跳板机地址、端口和网络访问权限。');
  if (code==='ER_BAD_DB_ERROR'||err.errno===1049) return fail('database','找不到默认数据库。','检查库名，或清空默认数据库后重新测试。');
  if (code==='ER_DBACCESS_DENIED_ERROR'||err.errno===1044) return fail('database','账号无权访问默认数据库。','选择有权限的库，或清空默认数据库后测试。');
  if (code==='ER_ACCESS_DENIED_ERROR'||err.errno===1045) return fail('auth','数据库拒绝了当前账号的登录请求。','检查用户名、密码及账号允许的来源地址。');
  if (code==='ER_CON_COUNT_ERROR') return fail('connect','数据库连接数已达上限。','稍后重试，或确认数据库的连接配额。');
  if (/public key retrieval|allowPublicKeyRetrieval|caching_sha2_password|sha256_password/i.test(detail) || code==='PUBLIC_KEY_RETRIEVAL_DISABLED' || code==='ER_NOT_SUPPORTED_AUTH_MODE')
    return fail('auth','数据库要求使用受保护的认证方式。','请在 SSL / TLS 中启用加密并配置可信 CA，核对账号认证方式。','AUTH_PROTOCOL');
  if (/TLS|CERT|SSL|SECURE_TRANSPORT/.test(code) || /certificate|TLS|SSL connection|secure transport/i.test(detail))
    return fail('tls','数据库 TLS 协商或证书校验失败。','检查 SSL / TLS 设置、证书路径和有效期，确认主机名与证书匹配。');
  if(step==='ping')return fail(step,'已建立连接，但数据库没有正常响应检测请求。','确认账号能查询服务器版本，然后重试。');
  if (code==='ETIMEDOUT'||code==='ERR_SOCKET_CONNECTION_TIMEOUT'||code==='CONNECT_TIMEOUT'||code==='PROTOCOL_SEQUENCE_TIMEOUT') {
    if(err.tcpConnected) return fail('handshake','已建立 TCP 连接，但数据库握手超时。','确认目标是正确的数据库端口，检查代理与内网访问路径。');
    return fail('tcp','连接数据库超时。','检查端口、防火墙和访问白名单。内网数据库可使用 SSH 隧道。');
  }
  if (['PROTOCOL_CONNECTION_LOST','ECONNRESET','EPIPE'].includes(code)){
    const msg=err.tcpConnected && err.receivedGreeting===false ? 'TCP 已连接，收到数据库握手前对端已断开。' : '数据库握手未完成，连接已断开。';
    return fail('handshake',msg,config.ssh?.enabled?'确认跳板机能访问数据库地址和端口，并检查数据库 TLS 要求。':'检查数据库端口、代理和访问白名单。内网 RDS 可通过能访问它的 SSH 跳板机连接。');
  }
  if (['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH'].includes(code)) return fail('tcp','无法连接数据库端口。','检查服务是否启动、地址与端口是否正确，以及网络访问权限。');
  if (config.type==='sqlite')return fail('connect','无法打开 SQLite 数据库。','检查文件路径、文件格式及当前用户的读写权限。');
  return fail('connect','连接未建立，暂时无法确定原因。','核对服务类型、网络、认证和加密设置，或复制诊断信息反馈。');
}
