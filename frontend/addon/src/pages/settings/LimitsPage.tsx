import { QueryState } from '@oakestra/ui';

import { useAccess } from '../../api';
import { DefaultLimitForm } from '../access/DefaultLimitForm';
import { SettingsFrame } from './SettingsFrame';

export function LimitsPage() {
  const access = useAccess();
  return (
    <SettingsFrame>
      <QueryState query={access} errorTitle="Could not load the settings" skeleton="form">
        {(accessData) => <DefaultLimitForm access={accessData} />}
      </QueryState>
    </SettingsFrame>
  );
}
