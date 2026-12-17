import type { RouteRecordRaw } from 'vue-router';

import { navTitle } from '../nav';

const routes: RouteRecordRaw[] = [
  {
    // Normalize existing direct links before mounting the conversation view.
    beforeEnter: (to) => {
      const id = to.params.conversationId;
      if (typeof id === 'string' && id) {
        return { path: '/inbox', query: { ...to.query, conversationId: id }, hash: to.hash, replace: true };
      }
    },
    component: () => import('#/views/channels/inbox.vue'),
    meta: {
      activePath: '/inbox',
      fullPathKey: false,
      icon: 'lucide:inbox',
      keepAlive: false,
      order: 7,
      title: 'gainosChannels.inbox.title',
    },
    name: 'Inbox',
    path: '/inbox/:conversationId?',
  },
  {
    component: () => import('#/views/channels/publishing.vue'),
    meta: {
      fullPathKey: false,
      icon: 'lucide:square-pen',
      keepAlive: false,
      order: 8,
      title: navTitle('publishing'),
    },
    name: 'Publishing',
    path: '/publishing',
  },
  {
    component: () => import('#/views/channels/publishing-drafts.vue'),
    meta: {
      fullPathKey: false,
      icon: 'lucide:file-text',
      keepAlive: false,
      order: 9,
      title: navTitle('publishingDrafts'),
    },
    name: 'PublishingDrafts',
    path: '/publishing/drafts',
  },
  {
    component: () => import('#/views/channels/publishing-history.vue'),
    meta: {
      fullPathKey: false,
      icon: 'lucide:history',
      keepAlive: false,
      order: 10,
      title: navTitle('publishingHistory'),
    },
    name: 'PublishingHistory',
    path: '/publishing/history',
  },
  {
    component: () => import('#/views/settings/channels.vue'),
    meta: {
      authority: ['admin'],
      fullPathKey: false,
      hideInMenu: true,
      icon: 'lucide:waypoints',
      keepAlive: false,
      title: 'gainosChannels.settings.title',
    },
    name: 'SettingsChannels',
    path: '/settings/channels',
  },
];

export default routes;
