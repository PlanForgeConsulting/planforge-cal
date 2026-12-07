import { BookingEventHandlerService as BaseBookingEventHandlerService } from "@calcom/platform-libraries/bookings";
import { Injectable } from "@nestjs/common";
import { Logger } from "@/lib/logger.bridge";

@Injectable()
export class BookingEventHandlerService extends BaseBookingEventHandlerService {
  constructor(bridgeLogger: Logger) {
    super({
      log: bridgeLogger,
    });
  }
}
