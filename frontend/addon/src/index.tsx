import './addon.css';

import { defineAddon } from '@oakestra/dashboard-sdk';
import { ServerCogIcon } from 'lucide-react';
import { lazy } from 'react';
import { ADDON_ID } from 'virtual:oakestra-addon';

import { KeysPage } from './pages/KeysPage';
import { ModelsPage } from './pages/ModelsPage';
import { OverviewPage } from './pages/OverviewPage';
import { PlacementPage } from './pages/PlacementPage';
import { PlaygroundPage } from './pages/PlaygroundPage';
import { AccessPage } from './pages/settings/AccessPage';
import { LimitsPage } from './pages/settings/LimitsPage';
import { SchedulerPage } from './pages/settings/SchedulerPage';

// Charts pull in recharts, so the page loads on first visit instead of with the addon.
const UsagePage = lazy(() => import('./pages/UsagePage').then((m) => ({ default: m.UsagePage })));

export default defineAddon({
  id: ADDON_ID,
  label: 'OpenAI API',
  routes: [
    { index: true, Component: OverviewPage },
    { path: 'models', crumb: 'Models', Component: ModelsPage },
    { path: 'placement', crumb: 'Placement', Component: PlacementPage },
    { path: 'usage', crumb: 'Usage', Component: UsagePage },
    // Playground and API keys are open to every user because the grant list is dynamic and a
    // nav item cannot be hidden per user; the pages show an empty state to users without access
    // and the backend enforces it on every call. Only Settings is gated by role.
    { path: 'playground', crumb: 'Playground', Component: PlaygroundPage },
    { path: 'keys', crumb: 'API keys', Component: KeysPage },
    // One sub-page per topic, each with its own draft; the parent only carries the role and crumb.
    {
      path: 'settings',
      crumb: 'Settings',
      roles: ['Admin'],
      children: [
        { index: true, Component: AccessPage },
        { path: 'limits', crumb: 'Limits', Component: LimitsPage },
        { path: 'scheduler', crumb: 'Scheduler', Component: SchedulerPage },
      ],
    },
  ],
  settings: {
    path: 'settings',
    description: 'Who may use the Playground and API keys, token limits and the scheduler.',
    roles: ['Admin'],
  },
  contributions: {
    'nav.items': [
      {
        id: 'main',
        label: 'OpenAI API',
        path: '',
        icon: ServerCogIcon,
        children: [
          { id: 'overview', label: 'Overview', path: '' },
          { id: 'models', label: 'Models', path: 'models' },
          { id: 'placement', label: 'Placement', path: 'placement' },
          { id: 'usage', label: 'Usage', path: 'usage' },
          { id: 'playground', label: 'Playground', path: 'playground' },
          { id: 'keys', label: 'API keys', path: 'keys' },
          { id: 'settings', label: 'Settings', path: 'settings', roles: ['Admin'] },
        ],
      },
    ],
  },
});
