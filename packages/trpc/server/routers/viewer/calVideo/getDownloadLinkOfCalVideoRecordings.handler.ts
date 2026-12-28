/// <reference types="@calcom/types/next-auth" />
import { BookingAccessService } from "@calcom/features/bookings/services/BookingAccessService";
import {
  getCalVideoRecordingById,
  getDownloadLinkOfCalVideoByRecordingId,
} from "@calcom/features/conferencing/lib/videoClient";
import { prisma } from "@calcom/prisma";
import { TRPCError } from "@trpc/server";
import type { WithSession } from "../../../createContext";
import type { TGetDownloadLinkOfCalVideoRecordingsInputSchema } from "./getDownloadLinkOfCalVideoRecordings.schema";

type GetDownloadLinkOfCalVideoRecordingsHandlerOptions = {
  ctx: WithSession;
  input: TGetDownloadLinkOfCalVideoRecordingsInputSchema;
};

export const getDownloadLinkOfCalVideoRecordingsHandler = async ({
  input,
  ctx,
}: GetDownloadLinkOfCalVideoRecordingsHandlerOptions) => {
  const { recordingId } = input;
  const userId = ctx.session?.user?.id;

  if (!userId) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }

  let recording: Awaited<ReturnType<typeof getCalVideoRecordingById>>;
  try {
    recording = await getCalVideoRecordingById(recordingId);
  } catch (err) {
    throw new TRPCError({ code: "BAD_REQUEST" });
  }

  // The access link must be requested for the exact recording whose room was authorized.
  if (!recording || recording.id !== recordingId) {
    throw new TRPCError({ code: "FORBIDDEN" });
  }

  const hasAccess = await new BookingAccessService(prisma).doesUserIdHaveAccessToCalVideoRoom({
    userId,
    roomName: recording.room_name,
  });
  if (!hasAccess) {
    throw new TRPCError({ code: "FORBIDDEN" });
  }

  try {
    const res = await getDownloadLinkOfCalVideoByRecordingId(recording.id);
    return res;
  } catch (err) {
    throw new TRPCError({
      code: "BAD_REQUEST",
    });
  }
};
