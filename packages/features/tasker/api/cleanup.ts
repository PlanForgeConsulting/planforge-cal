import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { isValidCronSecretBearer } from "@calcom/lib/server/cronAuth";

import tasker from "..";

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  if (!isValidCronSecretBearer(authHeader)) {
    return new Response("Unauthorized", { status: 401 });
  }
  await tasker.cleanup();
  return NextResponse.json({ success: true });
}
