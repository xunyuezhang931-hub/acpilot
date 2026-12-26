import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'ACPilot',
    description:
      'Unofficial Chrome sidebar agent powered by Doubao CLI (ACP): read pages, click, type, and run multi-tab tasks.',
    version: '0.2.0',
    icons: {
      16: 'icons/16.png',
      32: 'icons/32.png',
      48: 'icons/48.png',
      128: 'icons/128.png',
    },
    permissions: ['sidePanel', 'tabs', 'scripting', 'storage', 'activeTab'],
    host_permissions: ['<all_urls>'],
    action: {
      default_title: 'ACPilot — 在侧边栏使用豆包 CLI',
      default_icon: {
        16: 'icons/16.png',
        32: 'icons/32.png',
        48: 'icons/48.png',
        128: 'icons/128.png',
      },
    },
  },
});
