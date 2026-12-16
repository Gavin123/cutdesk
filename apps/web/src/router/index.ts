import { createRouter, createWebHistory } from 'vue-router';
import ProjectsHomeView from '../features/home/ProjectsHomeView.vue';
import M0WorkbenchView from '../features/m0-workbench/M0WorkbenchView.vue';
import MarketplaceView from '../features/marketplace/MarketplaceView.vue';
import SettingsCenterView from '../features/settings/SettingsCenterView.vue';
import InfiniteCanvasView from '../features/studio-canvas/InfiniteCanvasView.vue';
import StudioPipelineView from '../features/studio-pipeline/StudioPipelineView.vue';
import ViralStudioView from '../features/viral/ViralStudioView.vue';
import WriterStudioView from '../features/writer/WriterStudioView.vue';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'projects-home', component: ProjectsHomeView },
    { path: '/dev-workbench', name: 'dev-workbench', component: M0WorkbenchView },
    { path: '/studio/:projectId?', name: 'studio-pipeline', component: StudioPipelineView },
    { path: '/canvas/:projectId?', name: 'studio-canvas', component: InfiniteCanvasView },
    { path: '/writer/:projectId?', name: 'writer-studio', component: WriterStudioView },
    { path: '/viral/:projectId?', name: 'viral-studio', component: ViralStudioView },
    { path: '/settings', name: 'settings', component: SettingsCenterView },
    { path: '/marketplace', name: 'marketplace', component: MarketplaceView },
  ],
});
