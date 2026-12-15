import { ScheduledEvent } from '../types.js';

export function getEventOccurrences(events: ScheduledEvent[], now: number, offsetMs: number) {
  const localNow = new Date(now + offsetMs);
  return events.filter(event => event.enabled).map(event => {
    const [hour, minute] = event.time.split(':').map(Number);
    let time = Date.UTC(
      localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), hour, minute
    ) - offsetMs;
    const currentDay = localNow.getUTCDay();
    if (!event.days?.length) {
      if (time <= now - 60000) time += 24 * 60 * 60 * 1000;
    } else if (!event.days.includes(currentDay) || time <= now - 60000) {
      for (let daysToAdd = 1; daysToAdd <= 7; daysToAdd++) {
        if (event.days.includes((currentDay + daysToAdd) % 7)) {
          time += daysToAdd * 24 * 60 * 60 * 1000;
          break;
        }
      }
    }
    return { event, time };
  });
}
