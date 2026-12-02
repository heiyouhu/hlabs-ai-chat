// HLabs i18n — ui.* keys for the static markup baked into index.html.
//
// Loaded after i18n.js (which creates window.HLabsI18N) and before
// storage.js/app.js. Kept as an external file (not an inline <script>) so it
// complies with the Content-Security-Policy in index.html. The index.html
// elements themselves carry data-i18n / data-i18n-attr attributes; app.js
// calls applyStaticI18n(document) at startup to translate them at runtime,
// leaving the Chinese in the markup as a no-JS fallback.
//
// Dead keys are a gate failure, not a style issue: `scripts/check-docs.mjs`
// fails the build when a key defined here is referenced nowhere under public/.
// The Work Agent's Git panel left a dozen of them behind (ui.commitMessage,
// ui.diffTitle, ui.gitCommitHint, …) long after the feature was deleted.
Object.assign(window.HLabsI18N['zh-CN'], {
  // Desktop shell status overlay (public/shell-status.js).
  'shell.serverDownTitle': '本地服务已停止',
  'shell.serverDownBody':
    '应用窗口仍在，但负责对话的本地服务没有在运行。你的数据没有被删除——重启服务即可继续。',
  'shell.restart': '重启服务',
  'shell.restarting': '正在重启…',
  'shell.restartFailed': '重启失败：',
  'shell.openLogs': '打开日志',
  'shell.openData': '打开数据目录',
  'shell.portChangedTitle': '本地服务使用了不同的端口',
  'shell.portChangedBody':
    '首选端口被占用，本次改用了其他端口。会话记录按端口隔离保存，所以列表看起来是空的——数据没有丢。',
  'shell.preferredPort': '首选端口：',
  'shell.usePreferredPort': '改用首选端口',
  'ui.searchHistory': '搜索历史',
  'ui.collapseSidebar': '折叠侧栏',
  'ui.newChat': '新对话',
  'ui.startNewChat': '开启新对话',
  'ui.settings': '设置',
  'ui.toggleSidebar': '切换侧栏',
  'ui.welcomeHeading': '有什么我可以帮助你的？',
  'ui.scrollToBottom': '滚到底部',
  'ui.inputPlaceholder': '输入消息… (Shift+Enter 换行)',
  'ui.add': '添加',
  'ui.searchToggle': '智能搜索',
  'ui.toolsAttach': '添加附件',
  'ui.toolsResearch': '深度研究',
  'ui.researchToggle': '深度研究',
  'ui.modeChat': '对话',
  'ui.modeSwitchLabel': '模式切换',
  'ui.modeCode': '代码',
  'ui.modeCodeDisabled': 'Code 模式未启用（HLABS_CODE_MODE_ENABLED=0）',
  'ui.model': '模型',
  'ui.depthHigh': '高',
  'ui.send': '发送',
  'ui.searchHistoryPlaceholder': '搜索全部对话正文…（folder: 限定文件夹）',
  'ui.close': '关闭',
  'ui.searchEmpty': '输入关键词搜索全部对话正文；用 folder:名称 限定文件夹',
  'ui.searchResults': '搜索结果',
  'ui.responseComplete': '回复已完成',
  'ui.knowledgeBase': '知识库',
  'ui.openKnowledgeBase': '打开知识库',
});
Object.assign(window.HLabsI18N.en, {
  'shell.serverDownTitle': 'Local server stopped',
  'shell.serverDownBody':
    'The window is still open, but the local server that handles conversations is not running. Your data has not been deleted — restart the server to continue.',
  'shell.restart': 'Restart server',
  'shell.restarting': 'Restarting…',
  'shell.restartFailed': 'Restart failed: ',
  'shell.openLogs': 'Open logs',
  'shell.openData': 'Open data folder',
  'shell.portChangedTitle': 'The local server used a different port',
  'shell.portChangedBody':
    'The preferred port was taken, so this session used another one. Conversations are stored per port, which is why the list looks empty — your data is still there.',
  'shell.preferredPort': 'Preferred port: ',
  'shell.usePreferredPort': 'Switch to preferred port',
  'ui.searchHistory': 'Search history',
  'ui.collapseSidebar': 'Collapse sidebar',
  'ui.newChat': 'New chat',
  'ui.startNewChat': 'Start new chat',
  'ui.settings': 'Settings',
  'ui.toggleSidebar': 'Toggle sidebar',
  'ui.welcomeHeading': 'How can I help you?',
  'ui.scrollToBottom': 'Scroll to bottom',
  'ui.inputPlaceholder': 'Type a message… (Shift+Enter for newline)',
  'ui.add': 'Add',
  'ui.searchToggle': 'Smart search',
  'ui.toolsAttach': 'Attach files',
  'ui.toolsResearch': 'Deep research',
  'ui.researchToggle': 'Deep research',
  'ui.modeChat': 'Chat',
  'ui.modeSwitchLabel': 'Mode switch',
  'ui.modeCode': 'Code',
  'ui.modeCodeDisabled': 'Code mode is off (HLABS_CODE_MODE_ENABLED=0)',
  'ui.model': 'Model',
  'ui.depthHigh': 'High',
  'ui.send': 'Send',
  'ui.searchHistoryPlaceholder': 'Search chat history…',
  'ui.close': 'Close',
  'ui.searchEmpty': 'Type a keyword to search history',
  'ui.searchResults': 'Search results',
  'ui.responseComplete': 'Response complete',
  'ui.knowledgeBase': 'Knowledge',
  'ui.openKnowledgeBase': 'Open knowledge base',
});
