export function eventStartText(eventName: string, announcement: string): string {
  const start = `${eventName.trim()} is starting now.`;
  return announcement.trim() ? `${start} ${announcement.trim()}` : start;
}
