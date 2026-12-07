import type { ISimpleLogger } from "@calcom/features/di/shared/services/logger.service";
import { safeStringify } from "@calcom/lib/safeStringify";
import type { BookingCreatedPayload, BookingRescheduledPayload } from "./types";

interface BookingEventHandlerDeps {
  log: ISimpleLogger;
}

interface OnBookingCreatedParams {
  payload: BookingCreatedPayload;
}

interface OnBookingRescheduledParams {
  payload: BookingRescheduledPayload;
}

/**
 * Post-commit hooks. Anything that decides whether a booking may be stored (such as private link
 * usage) must run before the booking is written, not here.
 */
export class BookingEventHandlerService {
  private readonly log: BookingEventHandlerDeps["log"];

  constructor(deps: BookingEventHandlerDeps) {
    this.log = deps.log;
  }

  async onBookingCreated(params: OnBookingCreatedParams) {
    this.log.debug("onBookingCreated", safeStringify(params.payload));
  }

  async onBookingRescheduled(params: OnBookingRescheduledParams) {
    this.log.debug("onBookingRescheduled", safeStringify(params.payload));
  }
}
