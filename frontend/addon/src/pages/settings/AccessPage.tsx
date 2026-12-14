import { QueryState } from '@oakestra/ui';

import { useAccess, useDirectory, useMe } from '../../api';
import { adminNames, buildRows } from '../access/model';
import { PolicyForm } from '../access/PolicyForm';
import { UsersSection } from '../access/UsersSection';
import { SettingsFrame } from './SettingsFrame';

export function AccessPage() {
  const access = useAccess();
  const directory = useDirectory();
  const me = useMe().data;

  return (
    <SettingsFrame>
      <QueryState query={access} errorTitle="Could not load the settings" skeleton="form">
        {(accessData) => {
          // A failed directory call behaves like an unavailable one: the UI falls back to typed
          // names.
          const dir = directory.data;
          const admins = adminNames(dir, me);
          const rows = buildRows(accessData, dir, admins);
          return (
            <>
              <PolicyForm
                access={accessData}
                rows={rows}
                directoryAvailable={dir?.available === true}
              />
              <UsersSection
                data={accessData}
                rows={rows}
                directory={dir}
                admins={admins}
                directoryPending={directory.isPending}
              />
            </>
          );
        }}
      </QueryState>
    </SettingsFrame>
  );
}
