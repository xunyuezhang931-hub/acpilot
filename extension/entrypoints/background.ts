import { defineBackground } from 'wxt/utils/define-background';

export default defineBackground(() => {
  const enablePanel = () =>
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
  void enablePanel();
  chrome.runtime.onInstalled.addListener(enablePanel);
  chrome.runtime.onStartup.addListener(enablePanel);
});