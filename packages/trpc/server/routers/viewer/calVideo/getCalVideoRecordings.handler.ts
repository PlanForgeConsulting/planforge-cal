import { BookingAccessService } from "@calcom/features/bookings/services/BookingAccessService";
import { getRecordingsOfCalVideoByRoomName } from "@calcom/features/conferencing/lib/videoClient";
import { prisma } from "@calcom/prisma";
import type { TrpcSessionUser } from "@calcom/trpc/server/types";
import { TRPCError } from "@trpc/server";
import type { TGetCalVideoRecordingsInputSchema } from "./getCalVideoRecordings.schema";

type GetCalVideoRecordingsOptions = {
  ctx: {
    user: NonNullable<TrpcSessionUser>;
  };
  input: TGetCalVideoRecordingsInputSchema;
};

export const getCalVideoRecordingsHandler = async ({ ctx, input }: GetCalVideoRecordingsOptions) => {
  const { roomName } = input;

  const hasAccess = await new BookingAccessService(prisma).doesUserIdHaveAccessToCalVideoRoom({
    userId: ctx.user.id,
    roomName,
  });
  if (!hasAccess) {
    throw new TRPCError({ code: "FORBIDDEN" });
  }

  try {
    const res = await getRecordingsOfCalVideoByRoomName(roomName);
    return res;
  } catch (err) {
    throw new TRPCError({
      code: "BAD_REQUEST",
    });
  }
};
