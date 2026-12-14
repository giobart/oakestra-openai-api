import { useAddonPath } from '@oakestra/dashboard-sdk';
import { Page, TabNav, TabNavLink } from '@oakestra/ui';

/**
 * The header the settings pages share: one title, one tab per page. Each page saves its own
 * draft, so leaving a tab with unsaved changes asks first, like leaving any other form.
 */
export function SettingsFrame({ children }: { children: React.ReactNode }) {
  const addonPath = useAddonPath();
  return (
    <Page
      title="Settings"
      tabs={
        <TabNav aria-label="Settings sections">
          <TabNavLink href={addonPath('settings')} end>
            Access
          </TabNavLink>
          <TabNavLink href={addonPath('settings', 'limits')}>Limits</TabNavLink>
          <TabNavLink href={addonPath('settings', 'scheduler')}>Scheduler</TabNavLink>
        </TabNav>
      }
    >
      {children}
    </Page>
  );
}
