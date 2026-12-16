import { createPinia } from 'pinia';
import { createApp } from 'vue';
import App from './App.vue';
import { initDesktopBridgeIfAvailable } from './api/desktop-bridge.js';
import { router } from './router/index.js';
import './styles/theme.css';
import './styles/animations.css';

/** 启动前同步桌面端握手令牌，确保首帧 API / SSE / 媒体鉴权一致 */
async function bootstrap(): Promise<void> {
  try {
    await initDesktopBridgeIfAvailable();
  } catch (err) {
    console.error('[CutDesk] 桌面宿主桥接初始化失败，将继续挂载界面:', err);
  }

  const app = createApp(App);
  app.use(createPinia());
  app.use(router);
  app.mount('#app');
}

void bootstrap();
