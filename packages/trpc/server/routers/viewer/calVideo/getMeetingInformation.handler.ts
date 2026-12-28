import { VideoApiAdapterMap } from "@calcom/app-store/video.adapters.generated";
import { BookingAccessService } from "@calcom/features/bookings/services/BookingAccessService";
import { prisma } from "@calcom/prisma";
import type { TrpcSessionUser } from "@calcom/trpc/server/types";
import { TRPCError } from "@trpc/server";
import type { TGetMeetingInformationInputSchema } from "./getMeetingInformation.schema";

type GetMeetingInformationOptions = {
  ctx: {
    user: NonNullable<TrpcSessionUser>;
  };
  input: TGetMeetingInformationInputSchema;
};

export const getMeetingInformationHandler = async ({ ctx, input }: GetMeetingInformationOptions) => {
  const { roomName } = input;

  const hasAccess = await new BookingAccessService(prisma).doesUserIdHaveAccessToCalVideoRoom({
    userId: ctx.user.id,
    roomName,
  });
  if (!hasAccess) {
    throw new TRPCError({ code: "FORBIDDEN" });
  }

  try {
    const dailyVideoAdapterImport = VideoApiAdapterMap.dailyvideo;
    if (!dailyVideoAdapterImport) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Daily video adapter not available",
      });
    }

    const dailyVideoAdapterModule = await dailyVideoAdapterImport;
    const videoApiAdapter = dailyVideoAdapterModule.default();

    if (!videoApiAdapter || !videoApiAdapter.getMeetingInformation) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Meeting information feature not available",
      });
    }
    const res = await videoApiAdapter.getMeetingInformation(roomName);
    return res;
  } catch (err) {
    throw new TRPCError({
      code: "BAD_REQUEST",
    });
  }
};
