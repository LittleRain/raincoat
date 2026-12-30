// Build wall-clock times from the local calendar, including across DST changes.
export function dailySlots(times: string[], now: number) {
  const today = new Date(now);
  function slot(time: string, offset = 0) {
    const [hour, minute] = time.split(":").map(Number);
    return new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() + offset,
      hour,
      minute,
    ).getTime();
  }
  const ordered = [...times].sort();
  const slots = ordered.map((time) => slot(time)).sort((a, b) => a - b);
  return {
    latest: slots.findLast((t) => t <= now) ?? -Infinity,
    next: slots.find((t) => t > now) ?? slot(ordered[0], 1),
  };
}
