export function sessionHelp(example?: string): string[] {
  return [
    '/model — 查看当前模型及可选模型',
    ...(example ? [`/model ${example} — 切换本会话的模型`] : []),
    '/effort — 查看当前思考强度及可选等级',
    '/effort high — 设置本会话的思考强度',
    '/model default — 恢复默认模型',
    '/effort default — 恢复默认思考强度',
    '设置从下一条消息生效，重启后保留。/status 可查看两项设置。',
  ];
}
