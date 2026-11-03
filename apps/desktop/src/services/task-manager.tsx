import { useEffect, useRef } from "react";
import type { Queries } from "tinybase/with-schemas";
import {
  useScheduleTaskRun,
  useScheduleTaskRunCallback,
  useSetTask,
} from "tinytick/ui-react";

import { events as appleCalendarEvents } from "@hypr/plugin-calendar";

import {
  AUDIO_RETENTION_INTERVAL,
  AUDIO_RETENTION_TASK_ID,
  cleanupExpiredAudio,
} from "./audio-retention";
import { CALENDAR_SYNC_TASK_ID, syncCalendarEvents } from "./calendar";
import {
  checkEventNotifications,
  EVENT_NOTIFICATION_INTERVAL,
  EVENT_NOTIFICATION_TASK_ID,
  type NotifiedEventsMap,
} from "./event-notification";

import * as main from "~/store/tinybase/store/main";
import * as settings from "~/store/tinybase/store/settings";

const CALENDAR_SYNC_INTERVAL_MS = 60 * 1000;
const CALENDAR_SYNC_MAX_DURATION_MS = 5 * 60 * 1000;

export function TaskManager() {
  const store = main.UI.useStore(main.STORE_ID);
  const queries = main.UI.useQueries(main.STORE_ID);

  const settingsStore = settings.UI.useStore(settings.STORE_ID);
  const notifiedEventsRef = useRef<NotifiedEventsMap>(new Map());

  const scheduleCalendarSync = useScheduleTaskRunCallback(
    CALENDAR_SYNC_TASK_ID,
    undefined,
    0,
  );

  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const retryDelay = useRef(5000);

  useSetTask(
    CALENDAR_SYNC_TASK_ID,
    async () => {
      if (!store || !queries) return;
      clearTimeout(retryTimer.current);
      try {
        await syncCalendarEvents(
          store as main.Store,
          queries as Queries<main.Schemas>,
        );
        retryDelay.current = 5000;
      } catch (error) {
        console.error("[calendar-sync] Error running calendar sync:", error);
        if (retryDelay.current < CALENDAR_SYNC_INTERVAL_MS) {
          console.info("[calendar-sync] retry scheduled", {
            delayMs: retryDelay.current,
          });
          retryTimer.current = setTimeout(
            () => scheduleCalendarSync(),
            retryDelay.current,
          );
          retryDelay.current = Math.min(
            retryDelay.current * 2,
            CALENDAR_SYNC_INTERVAL_MS,
          );
        }
      }
    },
    [store, queries, scheduleCalendarSync],
    undefined,
    { maxDuration: CALENDAR_SYNC_MAX_DURATION_MS },
  );

  useEffect(() => {
    scheduleCalendarSync();
    const poll = setInterval(
      () => scheduleCalendarSync(),
      CALENDAR_SYNC_INTERVAL_MS,
    );
    const catchUp = (event: Event) => {
      console.info("[calendar-sync] catch-up requested", {
        trigger: event.type,
      });
      scheduleCalendarSync();
    };
    window.addEventListener("focus", catchUp);
    window.addEventListener("online", catchUp);
    const unlisten = appleCalendarEvents.calendarChangedEvent.listen(() => {
      scheduleCalendarSync();
    });

    return () => {
      clearInterval(poll);
      clearTimeout(retryTimer.current);
      window.removeEventListener("focus", catchUp);
      window.removeEventListener("online", catchUp);
      unlisten.then((fn) => fn());
    };
  }, [scheduleCalendarSync]);

  useSetTask(EVENT_NOTIFICATION_TASK_ID, async () => {
    if (!store || !settingsStore) return;
    checkEventNotifications(
      store as main.Store,
      settingsStore as settings.Store,
      notifiedEventsRef.current,
    );
  }, [store, settingsStore]);

  useScheduleTaskRun(EVENT_NOTIFICATION_TASK_ID, undefined, 0, {
    repeatDelay: EVENT_NOTIFICATION_INTERVAL,
  });

  useSetTask(AUDIO_RETENTION_TASK_ID, async () => {
    if (!store || !settingsStore) return;
    await cleanupExpiredAudio(
      store as main.Store,
      settingsStore as settings.Store,
    );
  }, [store, settingsStore]);

  useScheduleTaskRun(AUDIO_RETENTION_TASK_ID, undefined, 0, {
    repeatDelay: AUDIO_RETENTION_INTERVAL,
  });

  return null;
}
