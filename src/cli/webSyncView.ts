export const syncHtml=`
<dialog id="ws" aria-labelledby="ws-heading">
  <div class="cbui-row ws-bar">
    <strong id="ws-heading">同步工作台</strong>
    <button class="cbui-button" id="ws-close">关闭</button>
  </div>
  <div class="cbui-row ws-tabs" role="group" aria-label="工作台操作">
    <button class="cbui-button" id="ws-content">工作台内容</button>
    <button class="cbui-button" id="ws-send">上传备份</button>
    <button class="cbui-button" id="ws-receive">恢复备份</button>
  </div>
  <div class="ws-body" id="ws-body">
    <section class="ws-columns" id="ws-local">
      <div class="cbui-stack">
        <h3>浏览偏好</h3>
        <div class="ws-columns">
          <label>主题<select class="cbui-input" id="ws-theme"><option value="light">浅色</option><option value="dark">深色</option></select></label>
          <label>每页行数<input class="cbui-input" type="number" min="1" max="200" id="ws-limit"></label>
        </div>
        <button class="cbui-button" id="ws-prefs">保存偏好</button>
        <h3>工作台连接</h3>
        <div class="cbui-stack" id="ws-source">
          <label>已授权的连接<select class="cbui-input" id="ws-alias"></select></label>
          <button class="cbui-button" id="ws-seed">导入连接信息</button>
          <small>仅导入连接配置，不含服务器密码、数据库文件或文件路径。</small>
        </div>
        <small>导入和恢复不会改变可查询的表。</small>
        <ul id="ws-entries"></ul>
      </div>
      <div class="cbui-stack">
        <h3>SQL 收藏</h3>
        <label>当前条目<select class="cbui-input" id="ws-sql"></select></label>
        <label>标题<input class="cbui-input" id="ws-title" maxlength="256" autocomplete="off"></label>
        <label>SQL 内容<textarea class="cbui-input" id="ws-text" rows="7" spellcheck="false" autocomplete="off"></textarea></label>
        <small>仅保存文本，不执行 SQL。请勿写入密码或个人信息。</small>
        <div class="cbui-row">
          <button class="cbui-button" id="ws-save" data-variant="primary">保存 SQL</button>
          <button class="cbui-button" id="ws-delete" hidden>删除</button>
        </div>
      </div>
    </section>
    <section class="ws-columns" id="ws-transfer" hidden>
      <div class="cbui-stack" id="ws-fields">
        <label>WebDAV 文件<select class="cbui-input" id="ws-url"></select></label>
        <label id="ws-accounts">WebDAV 账号<select class="cbui-input" id="ws-account"></select></label>
        <div class="ws-columns" id="ws-manual">
          <label>用户名<input class="cbui-input" id="ws-user" maxlength="255" autocomplete="off"></label>
          <label>应用密码<input type="password" class="cbui-input" id="ws-secret" maxlength="4096" autocomplete="new-password"></label>
        </div>
        <button class="cbui-button" id="ws-remember">加密保存 WebDAV 账号</button>
        <label>同步口令<input type="password" autocomplete="new-password" class="cbui-input" id="ws-password" maxlength="256"></label>
        <div class="cbui-stack" id="ws-upload">
          <label>再次输入口令<input type="password" autocomplete="new-password" class="cbui-input" id="ws-repeat" maxlength="256"></label>
          <label>上传频率<select class="cbui-input" id="ws-interval"></select></label>
          <small id="ws-recurring" hidden>确认后，服务端会加密保存账号及同步口令。仅在已登录页面打开期间检查变化。</small>
        </div>
        <small>同步口令为 10 至 128 个字符。由本机服务访问 WebDAV 并加解密，请只使用可信服务。</small>
      </div>
      <div class="cbui-stack">
        <h3 id="ws-range">同步范围</h3>
        <div class="cbui-stack" id="ws-scope"></div>
        <div class="cbui-stack" id="ws-review" hidden>
          <h3>核对本次操作</h3>
          <div id="ws-summary" tabindex="-1"></div>
          <label id="ws-sensitive" hidden><input type="checkbox" id="ws-agree">我已核对以上凭据、指纹及目标，确认允许本次传输和所选定时上传。</label>
        </div>
      </div>
    </section>
    <section id="ws-schedule" class="cbui-stack" hidden>
      <h3>定时上传</h3>
      <div id="ws-clock"></div>
      <div class="cbui-row">
        <button class="cbui-button" id="ws-check">立即检查</button>
        <button class="cbui-button" id="ws-stop">停止定时上传</button>
      </div>
    </section>
  </div>
  <div class="cbui-row ws-bar ws-foot">
    <span role="status" id="ws-message"></span>
    <button class="cbui-button" id="ws-reset" hidden>取消预览</button>
    <button class="cbui-button" id="ws-preview" hidden>预览</button>
    <button class="cbui-button" id="ws-apply" data-variant="primary" hidden>确认上传</button>
  </div>
</dialog>`;

export const syncStyle=`
#ws{color:var(--cb-text);background:var(--cb-panel);border:1px solid var(--cb-border);border-radius:var(--cb-radius-lg);padding:0;width:min(840px,96vw);max-width:96vw;max-height:94dvh;box-shadow:var(--cb-shadow);overflow:hidden}
#ws[open]{display:flex;flex-direction:column}
#ws::backdrop{background:var(--cb-overlay)}
.ws-bar,.ws-tabs{padding:12px 18px;justify-content:space-between;flex-wrap:wrap}
.ws-tabs{justify-content:flex-start;padding-top:0;border-bottom:1px solid var(--cb-border)}
.ws-foot{border-top:1px solid var(--cb-border)}
.ws-body{overflow:auto;min-height:0;padding:18px;overflow-wrap:anywhere}
.ws-columns{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:20px}
.ws-columns .ws-columns{gap:10px}
#ws h3{font-size:var(--cb-font-body);margin:0}
#ws h3:not(:first-child),#ws-schedule,#ws-review{padding-top:14px;margin-top:10px;border-top:1px solid var(--cb-border)}
#ws .cbui-input{margin-top:5px;width:100%;max-width:100%}
#ws label{min-width:0}
#ws .cbui-stack>button{align-self:flex-start}
#ws input[type=checkbox]{accent-color:var(--cb-accent);vertical-align:middle}
#ws input:focus-visible,#ws summary:focus-visible{outline:2px solid var(--cb-focus);outline-offset:2px}
#ws small,#ws-clock,#ws-message{color:var(--cb-muted)}
#ws-message{flex:1;min-width:110px;overflow-wrap:anywhere}
#ws-message[data-error=true]{color:var(--cb-danger)}
#ws-text{font-family:var(--cb-mono)}
#ws ul{padding:0;margin:0;list-style:none}
#ws-scope details{border-bottom:1px solid var(--cb-border);padding-bottom:6px}
#ws summary{cursor:pointer}
#ws-scope label{display:block;padding:4px 0}
#ws-scope details label{margin-left:12px}
#ws-scope label.ws-credential{margin-left:28px;color:var(--cb-muted)}
#ws-summary{white-space:pre-wrap;background:var(--cb-surface);padding:10px;border-radius:var(--cb-radius-md)}
@media(max-width:640px){
  .ws-columns{grid-template-columns:minmax(0,1fr)}
  .ws-bar,.ws-tabs,.ws-body{padding:10px}
  #ws-message{flex-basis:100%}
  #ws-message:empty{display:none}
  header{flex-wrap:wrap;min-height:var(--cb-header-height);height:auto;padding:6px 10px}
  #browser>.cbui-row{flex-wrap:wrap}
}
`;
