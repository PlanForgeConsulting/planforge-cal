import { WEBAPP_URL } from "@calcom/lib/constants";
import { defaultResponderForAppDir } from "app/api/defaultResponderForAppDir";
import { NextResponse } from "next/server";

/**
 * Older booking request emails linked here to accept or reject on GET. Mail scanners fetch those
 * links, so they no longer act; the host confirms from their signed-in bookings list instead.
 */
async function handler() {
  return NextResponse.redirect(new URL("/bookings/unconfirmed", WEBAPP_URL));
}

export const GET = defaultResponderForAppDir(handler);
