import { ensureDaily } from './games';
import { startDailyScheduler } from '../../../server/src/services/dailyScheduler';

export { startDailyScheduler } from '../../../server/src/services/dailyScheduler';

// Every app instance runs this worker. ensureDaily's distributed lock and unique
// date key keep the same three decks fixed across workers and player requests.
export function startLocationDailyScheduler(): () => Promise<void> {
  return startDailyScheduler('location', ensureDaily);
}
