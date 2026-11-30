import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { isValidCronSecretBearer } from "@calcom/lib/server/cronAuth";

import tasker from "..";

export async function GET(request: NextRequest) {
  if (!isValidCronSecretBearer(request.headers.get("authorization"))) {
    return new Response("Unauthorized", { status: 401 });
  }
  await tasker.cleanup();
  return NextResponse.json({ success: true });
}
