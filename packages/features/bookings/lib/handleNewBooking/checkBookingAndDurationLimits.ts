import dayjs from "@calcom/dayjs";
import type { CheckBookingLimitsService } from "@calcom/features/bookings/lib/checkBookingLimits";
import { checkDurationLimits } from "@calcom/features/bookings/lib/checkDurationLimits";
import type { IntervalLimit } from "@calcom/lib/intervalLimits/intervalLimitSchema";
import { withReporting } from "@calcom/lib/sentryWrapper";

import type { NewBookingEventType } from "./getEventTypesFromDB";

type EventType = Pick<NewBookingEventType, "bookingLimits" | "durationLimits" | "id" | "schedule">;

type InputProps = {
  eventType: EventType;
  reqBodyStart: string;
  reqBodyEnd?: string;
  reqBodyRescheduleUid?: string;
};

export interface ICheckBookingAndDurationLimitsService {
  checkBookingLimitsService: CheckBookingLimitsService;
}

export class CheckBookingAndDurationLimitsService {
  constructor(private readonly dependencies: ICheckBookingAndDurationLimitsService) {}

  checkBookingAndDurationLimits = withReporting(
    this._checkBookingAndDurationLimits.bind(this),
    "checkBookingAndDurationLimits"
  );

  async _checkBookingAndDurationLimits({
    eventType,
    reqBodyStart,
    reqBodyEnd,
    reqBodyRescheduleUid,
  }: InputProps) {
    if (
      Object.prototype.hasOwnProperty.call(eventType, "bookingLimits") ||
      Object.prototype.hasOwnProperty.call(eventType, "durationLimits")
    ) {
      const start = dayjs(reqBodyStart);
      const anchorDates = [start.toDate()];
      // A booking that runs into the next day/week/month/year also occupies that window's cap.
      if (reqBodyEnd && dayjs(reqBodyEnd).isAfter(start)) {
        anchorDates.push(dayjs(reqBodyEnd).subtract(1, "millisecond").toDate());
      }

      for (const anchorDate of anchorDates) {
        if (eventType.bookingLimits && Object.keys(eventType.bookingLimits).length > 0) {
          await this.dependencies.checkBookingLimitsService.checkBookingLimits(
            eventType.bookingLimits as IntervalLimit,
            anchorDate,
            eventType.id,
            reqBodyRescheduleUid,
            eventType.schedule?.timeZone
          );
        }
        if (eventType.durationLimits) {
          await checkDurationLimits(
            eventType.durationLimits as IntervalLimit,
            anchorDate,
            eventType.id,
            reqBodyRescheduleUid
          );
        }
      }
    }
  }
}
