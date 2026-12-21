import { WEBAPP_URL } from "@calcom/lib/constants";
import { BookingConfirmationForm, CallToAction, CallToActionTable, Separator } from "../components";
import { OrganizerScheduledEmail } from "./OrganizerScheduledEmail";

export const OrganizerRequestEmailV2 = (props: React.ComponentProps<typeof OrganizerScheduledEmail>) => {
  const { uid } = props.calEvent;
  const userId = props.calEvent.organizer.id;
  const token = props.calEvent.oneTimePassword;
  const t = props.calEvent.organizer.language.translate;
  const actionUrl = (action: "accept" | "reject") => {
    //TODO: We should switch to using org domain if available
    const url = new URL("/api/verify-booking-token/", WEBAPP_URL);
    url.searchParams.set("token", token ?? "");
    url.searchParams.set("userId", String(userId));
    url.searchParams.set("bookingUid", uid ?? "");
    url.searchParams.set("action", action);
    return url.toString();
  };

  return (
    <OrganizerScheduledEmail
      title={
        props.title || props.calEvent.recurringEvent?.count
          ? "event_awaiting_approval_recurring"
          : "event_awaiting_approval"
      }
      subtitle={<>{t("someone_requested_an_event")}</>}
      headerType="calendarCircle"
      subject="event_awaiting_approval_subject"
      callToAction={
        token ? (
          <BookingConfirmationForm action={actionUrl("reject")}>
            <CallToActionTable>
              <CallToAction label={t("confirm")} href={actionUrl("accept")} startIconName="confirmIcon" />
              <Separator />
              <CallToAction label={t("reject")} startIconName="rejectIcon" secondary />
            </CallToActionTable>
          </BookingConfirmationForm>
        ) : (
          <CallToActionTable>
            <CallToAction
              label={t("confirm_or_reject_request")}
              href={new URL("/bookings/unconfirmed", WEBAPP_URL).toString()}
            />
          </CallToActionTable>
        )
      }
      {...props}
    />
  );
};
