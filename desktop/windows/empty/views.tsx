import { Button } from '../../../src/renderer/design-system';

export function ObjectTree() { return null; }
export function CopiedTableBar() { return null; }
export function TransferRecoveryDialog() { return null; }
export function DataTab() {
  return <div className="ct-empty">
    此操作需要数据工作台。请安装与当前版本匹配的 .cbw 文件，再重启应用。
    <Button onClick={()=>window.connbaseDesktop?.manage()}>安装数据工作台</Button>
  </div>;
}
