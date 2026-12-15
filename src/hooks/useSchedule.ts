import { useState, useEffect, useRef, useCallback } from 'react';
import { speech } from '../lib/speech';
import { ScheduledEvent } from '../types';

export type { ScheduledEvent };

export function useSchedule(
  events: ScheduledEvent[],
  onEventTrigger: (e: ScheduledEvent) => void,
  voiceCountdown: boolean,
  warnings: number[]
) {
  const [nextEvent, setNextEvent] = useState<ScheduledEvent | null>(null);
  const [timeLeft, setTimeLeft] = useState(0);
  const [progress, setProgress] = useState(0);

  const targetTimeRef = useRef<number | null>(null);
  const initialDurationRef = useRef<number | null>(null);
  const lastSpokenRef = useRef<number | null>(null);
  const lastDisplayedSecondsRef = useRef<number | null>(null);
  const lastProgressUpdateRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const onEventTriggerRef = useRef(onEventTrigger);
  onEventTriggerRef.current = onEventTrigger;

  const calculateUpcoming = useCallback(() => {
    if (events.length === 0) return null;
    const now = Date.now();
    let bestEvent: ScheduledEvent | null = null;
    let bestTime = Infinity;

    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Manila',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
      hour12: false
    });
    const parts = formatter.formatToParts(new Date(now));
    const map: Record<string, number> = {};
    for (const part of parts) {
      if (part.type !== 'literal') map[part.type] = parseInt(part.value, 10);
    }
    const tzDate = Date.UTC(map.year, map.month - 1, map.day, map.hour === 24 ? 0 : map.hour, map.minute, map.second);
    const utcDate = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate(), new Date(now).getUTCHours(), new Date(now).getUTCMinutes(), new Date(now).getUTCSeconds());
    const offsetMs = tzDate - utcDate;
    const localNowDate = new Date(now + offsetMs);

    events.filter(e => e.enabled).forEach(e => {
       const [h, m] = e.time.split(':').map(Number);
       const targetLocalTime = Date.UTC(
         localNowDate.getUTCFullYear(),
         localNowDate.getUTCMonth(),
         localNowDate.getUTCDate(),
         h, m, 0, 0
       );
       let t = targetLocalTime - offsetMs;
       
       const currentDay = localNowDate.getUTCDay();
       if (!e.days || e.days.length === 0) {
         // If it's already past for today, schedule for tomorrow
         if (t <= now) {
           t += 24 * 60 * 60 * 1000;
         }
       } else {
           if (e.days.includes(currentDay) && t > now) {
               // valid for today
           } else {
               let daysToAdd = 1;
               while (daysToAdd <= 7) {
                   const nextDay = (currentDay + daysToAdd) % 7;
                   if (e.days.includes(nextDay)) {
                       t += daysToAdd * 24 * 60 * 60 * 1000;
                       break;
                   }
                   daysToAdd++;
               }
           }
       }

       if (t < bestTime) {
         bestTime = t;
         bestEvent = e;
       }
    });

    return bestEvent ? { event: bestEvent as ScheduledEvent, time: bestTime } : null;
  }, [events]);

  const updateIdleState = useCallback(() => {
    const upcoming = calculateUpcoming();
    if (upcoming) {
        setNextEvent(upcoming.event);
        targetTimeRef.current = upcoming.time;
        const msLeft = Math.max(1, upcoming.time - Date.now());
        const secondsLeft = Math.ceil(msLeft / 1000);
        initialDurationRef.current = msLeft;
        lastSpokenRef.current = null;
        lastDisplayedSecondsRef.current = secondsLeft;
        lastProgressUpdateRef.current = Date.now();
        setProgress(0);
        setTimeLeft(secondsLeft);
    } else {
        setNextEvent(null);
        targetTimeRef.current = null;
        lastDisplayedSecondsRef.current = 0;
        setTimeLeft(0);
        setProgress(0);
    }
  }, [calculateUpcoming]);

  const tick = useCallback(() => {
    if (!targetTimeRef.current || !nextEvent) {
      const upcoming = calculateUpcoming();
      if (!upcoming) {
         // Pause tick logic loop basically when there are no events.
         return;
      }
      setNextEvent(upcoming.event);
      targetTimeRef.current = upcoming.time;
      initialDurationRef.current = upcoming.time - Date.now();
      lastSpokenRef.current = null;
      lastDisplayedSecondsRef.current = null;
      rafRef.current = requestAnimationFrame(tick);
      return;
    }

    const now = Date.now();
    let msLeft = targetTimeRef.current - now;

    if (msLeft <= 0) {
      if (nextEvent) {
        onEventTriggerRef.current(nextEvent);
      }
      
      // Reset to find the next one
      setNextEvent(null);
      targetTimeRef.current = null;
      lastSpokenRef.current = null;
      lastDisplayedSecondsRef.current = 0;
      setTimeLeft(0);
      setProgress(1); // flash full
      
      rafRef.current = requestAnimationFrame(tick);
      return;
    }

    const secsLeft = Math.ceil(msLeft / 1000);
    if (lastDisplayedSecondsRef.current !== secsLeft) {
      lastDisplayedSecondsRef.current = secsLeft;
      setTimeLeft(secsLeft);
    }

    if (now - lastProgressUpdateRef.current >= 100) {
      const initD = initialDurationRef.current || 1;
      setProgress(1 - (msLeft / initD));
      lastProgressUpdateRef.current = now;
    }

    if (voiceCountdown) {
      if (secsLeft === 12 && lastSpokenRef.current !== 12) {
        lastSpokenRef.current = 12;
        speech.speak(`${nextEvent.name} is starting in...`, 1.0, true);
      } else if (secsLeft <= 10 && secsLeft > 0 && lastSpokenRef.current !== secsLeft) {
        lastSpokenRef.current = secsLeft;
        speech.speak(secsLeft.toString(), 1.0, true);
      }
    }
    
    if (secsLeft % 60 === 0 && secsLeft > 0) {
      const minsLeft = Math.floor(secsLeft / 60);
      if (warnings.includes(minsLeft) && lastSpokenRef.current !== secsLeft) {
        lastSpokenRef.current = secsLeft;
        speech.speak(`The ${nextEvent.name} starts in ${minsLeft} minute${minsLeft > 1 ? 's' : ''}.`, 1.0, true);
      }
    }

    rafRef.current = requestAnimationFrame(tick);


  }, [nextEvent, calculateUpcoming, voiceCountdown, warnings]);

  // Recalculate if events change
  useEffect(() => {
    updateIdleState();
  }, [events, updateIdleState]);

  useEffect(() => {
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [tick]);

  return { nextEvent, timeLeft, progress };
}
