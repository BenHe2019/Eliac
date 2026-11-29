// 点工具栏图标：已经开着就切过去，否则新开一个标签页。
const APP_URL = chrome.runtime.getURL('app/index.html');

chrome.action.onClicked.addListener(async () => {
  const [open] = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
  if (open) {
    await chrome.tabs.update(open.tabId, { active: true });
    await chrome.windows.update(open.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: APP_URL });
  }
});
