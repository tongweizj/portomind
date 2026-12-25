import { useSearchParams } from 'react-router';
import AlertRules from '../Alerts/AlertRules';
import HouseholdAlerts from '../../components/Reminders/HouseholdAlerts';
import PendingAlerts from '../../components/Reminders/PendingAlerts';
import { Segmented } from '../../components/ui';
import {
  REMINDER_VIEW_ASSETS,
  REMINDER_VIEW_PARAM,
  REMINDER_VIEW_PENDING,
  REMINDER_VIEW_RULES,
  REMINDER_VIEWS,
  normalizeReminderView,
  reminderViewParams,
} from '../../constants/logTabs';

export default function Reminders() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeView = normalizeReminderView(searchParams.get(REMINDER_VIEW_PARAM));
  const active = REMINDER_VIEWS.find(view => view.key === activeView);

  const selectView = (key) => {
    if (key === activeView) return;
    setSearchParams(reminderViewParams(searchParams, key));
  };

  return (
    <div className="space-y-4">
      <Segmented
        label="提醒视图"
        value={activeView}
        onChange={selectView}
        items={REMINDER_VIEWS.map(view => ({
          key: view.key,
          label: view.label,
          attrs: { 'data-reminder-view': view.key },
        }))}
      />
      <section role="tabpanel" aria-label={active.label} className="space-y-4">
        <h2 className="text-lg font-semibold text-gray-800">{active.label}</h2>
        {activeView === REMINDER_VIEW_PENDING && <PendingAlerts />}
        {activeView === REMINDER_VIEW_RULES && <AlertRules />}
        {activeView === REMINDER_VIEW_ASSETS && <HouseholdAlerts />}
      </section>
    </div>
  );
}
