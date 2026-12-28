// 本插件自己产生的消息来源 kind（会话日志里能区分"QQ 入站"与 Web UI 输入）。
// DSH 0.4 起 MessageSourceMap 在 @deepseek-ai/dsh-llm/types 上声明合并（根入口仅保留运行时导出）。
import type {} from '@deepseek-ai/dsh-llm/types'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'plugin:dsh-napcat': { kind: 'plugin:dsh-napcat' }
  }
}
