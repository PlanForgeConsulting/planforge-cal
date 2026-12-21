import { getTranslation } from "@calcom/i18n/server";
import { WEBAPP_URL } from "@calcom/lib/constants";
import { distributedTracing } from "@calcom/lib/tracing/factory";
import prisma from "@calcom/prisma";
import { BookingStatus } from "@calcom/prisma/enums";
import { confirmHandler } from "@calcom/trpc/server/routers/viewer/bookings/confirm.handler";
import { TRPCError } from "@trpc/server";
import { defaultResponderForAppDir } from "app/api/defaultResponderForAppDir";
import { parseRequestData } from "app/api/parseRequestData";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { z } from "zod";

enum DirectAction {
  ACCEPT = "accept",
  REJECT = "reject",
}

const querySchema = z.object({
  action: z.nativeEnum(DirectAction),
  token: z.string().min(1),
  bookingUid: z.string(),
  userId: z.string().optional(),
});

function errorRedirect(bookingUid: string, message = "Error confirming booking") {
  return NextResponse.redirect(
    new URL(`/booking/${bookingUid}?error=${encodeURIComponent(message)}`, WEBAPP_URL),
    { status: 303 }
  );
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Mail clients and link scanners fetch every URL in a message, so GET only shows a page
 * with a button. The booking changes only when the host submits that form.
 */
async function getHandler(request: NextRequest) {
  const queryParams = Object.fromEntries(request.nextUrl.searchParams.entries());
  const parsed = querySchema.safeParse(queryParams);
  if (!parsed.success) return errorRedirect(queryParams.bookingUid || "");

  const { action } = parsed.data;
  const t = await getTranslation("en", "common");
  const formAction = new URL(`${request.nextUrl.pathname}${request.nextUrl.search}`, WEBAPP_URL).toString();
  const reasonField =
    action === DirectAction.REJECT
      ? `<label for="reason">${escapeHtml(t("rejection_reason"))}</label><textarea id="reason" name="reason" rows="3"></textarea>`
      : "";
  const submitLabel = t(action === DirectAction.ACCEPT ? "confirm" : "reject");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${escapeHtml(t("confirm_or_reject_request"))}</title>
<style>
body{font-family:Roboto,Helvetica,sans-serif;display:flex;justify-content:center;padding:4rem 1rem;color:#101010}
form{display:flex;flex-direction:column;gap:.75rem;max-width:28rem;width:100%}
textarea{font:inherit;padding:.5rem;border:1px solid #d1d5db;border-radius:6px}
button{font:inherit;padding:.625rem 1rem;border:0;border-radius:6px;background:#101010;color:#fff;cursor:pointer}
</style>
</head>
<body>
<form method="POST" action="${escapeHtml(formAction)}">
<h1>${escapeHtml(t("confirm_or_reject_request"))}</h1>
${reasonField}
<button type="submit">${escapeHtml(submitLabel)}</button>
</form>
</body>
</html>`;

  return new NextResponse(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
    },
  });
}

async function postHandler(request: NextRequest) {
  const queryParams = Object.fromEntries(request.nextUrl.searchParams.entries());

  try {
    const { action, token, bookingUid } = querySchema.parse(queryParams);
    const body = await parseRequestData(request).catch(() => ({}));
    const { reason } = z.object({ reason: z.string().optional() }).parse(body || {});

    return await handleBookingAction(action, token, bookingUid, reason);
  } catch {
    return errorRedirect(queryParams.bookingUid || "");
  }
}

async function handleBookingAction(action: DirectAction, token: string, bookingUid: string, reason?: string) {
  const booking = await prisma.booking.findFirst({
    where: { oneTimePassword: token, uid: bookingUid, status: BookingStatus.PENDING },
    select: { id: true, uid: true, userId: true, recurringEventId: true },
  });

  if (!booking || !booking.userId) return errorRedirect(bookingUid);

  // Single use: the token is consumed atomically and only while the booking is still pending.
  const consumed = await prisma.booking.updateMany({
    where: { id: booking.id, oneTimePassword: token, status: BookingStatus.PENDING },
    data: { oneTimePassword: null },
  });
  if (consumed.count !== 1) return errorRedirect(booking.uid);

  const user = await prisma.user.findUniqueOrThrow({
    where: { id: booking.userId },
    select: {
      id: true,
      uuid: true,
      email: true,
      username: true,
      role: true,
      destinationCalendar: true,
    },
  });

  try {
    await confirmHandler({
      ctx: {
        user: {
          id: user.id,
          uuid: user.uuid,
          email: user.email,
          username: user.username ?? "",
          role: user.role,
          destinationCalendar: user.destinationCalendar ?? null,
        },
        traceContext: distributedTracing.createTrace("confirm_booking_verify_token"),
      },
      input: {
        bookingId: booking.id,
        recurringEventId: booking.recurringEventId || undefined,
        confirmed: action === DirectAction.ACCEPT,
        /** Ignored reason input unless we're rejecting */
        reason: action === DirectAction.REJECT ? reason : undefined,
        emailsEnabled: true,
      },
    });
  } catch (e) {
    let message = "Error confirming booking";
    if (e instanceof TRPCError) message = e.message;
    return errorRedirect(booking.uid, message);
  }

  return NextResponse.redirect(new URL(`/booking/${booking.uid}`, WEBAPP_URL), { status: 303 });
}

export const GET = defaultResponderForAppDir(getHandler);
export const POST = defaultResponderForAppDir(postHandler);
