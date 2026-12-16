// RPC 端点路径的单一事实源（host 注册与 client 调用共用，避免字符串漂移）。
//
// 必须零依赖（纯常量）：client bundle 会引入此文件，任何 node 依赖
// 都会污染浏览器构建（build.test 守护）。

/** /status 只读快照端点（M4）。 */
export const STATUS_ENDPOINT = '/api/dsh-imessage/status';
/** M9 companion「立即唤醒」端点（分叉⑦：设置页按钮）。 */
export const COMPANION_TRIGGER_ENDPOINT = '/api/dsh-imessage/companion/trigger';
