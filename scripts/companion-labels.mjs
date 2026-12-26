// Exact labels from the companion resources. Never change language or sync scope for a test.
export const companionStrings = [
  {
    send_test: 'Send test notification',
    test_title: 'AAPhone connection test',
    source_filter: 'Sources · %1$s',
    all_apps: 'All apps',
    select_sources: 'Choose source apps',
    cancel: 'Cancel',
    package_title: 'Sync these packages only',
    guide_test: 'Test in background',
    background_start: 'Start background service',
    background_stop: 'Stop background service',
    background_test_title: 'AAPhone background test',
    guide_test_ack: 'Last background test received by computer · %1$s',
    background_settings: 'Background settings',
    guide_back: 'Back',
  },
  {
    send_test: '发送测试通知',
    test_title: 'AAPhone 连接测试',
    source_filter: '来源范围 · %1$s',
    all_apps: '全部应用',
    select_sources: '选择来源应用',
    cancel: '取消',
    package_title: '只同步这些包名',
    guide_test: '退到后台并测试',
    background_start: '开启常驻服务',
    background_stop: '停止常驻服务',
    background_test_title: 'AAPhone 后台测试',
    guide_test_ack: '上次后台测试已送达电脑 · %1$s',
    background_settings: '后台运行设置',
    guide_back: '返回主页',
  },
]

export function companionLabels(nodes) {
  const matches = companionStrings.filter((strings) =>
    nodes.some((node) => node.package === 'dev.aaphone.bridge' && node.text === strings.send_test),
  )
  if (matches.length !== 1)
    throw new Error('Open the AAPhone home screen with Send test notification visible.')
  return matches[0]
}
