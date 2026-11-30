import { findUsersForAvailabilityCheck } from "@calcom/features/availability/lib/findUsersForAvailabilityCheck";
import { getUserAvailabilityService } from "@calcom/features/di/containers/GetUserAvailability";
import { TRPCError } from "@trpc/server";
import type { TrpcSessionUser } from "../../../types";
import type { TUserInputSchema } from "./user.schema";

type UserOptions = {
  ctx: {
    user: NonNullable<TrpcSessionUser>;
  };
  input: TUserInputSchema;
};

export const userHandler = async ({ ctx, input }: UserOptions) => {
  // Busy times carry booking titles and booking ids, so the row is bound to the session user's id
  // rather than resolved from the requested username.
  const user = await findUsersForAvailabilityCheck({ where: { id: ctx.user.id } });
  if (!user) throw new TRPCError({ code: "NOT_FOUND", message: "User not found" });
  if (user.username !== input.username) {
    throw new TRPCError({ code: "FORBIDDEN", message: "You can only view your own availability" });
  }

  const userAvailabilityService = getUserAvailabilityService();
  return userAvailabilityService.getUserAvailabilityIncludingBusyTimesFromLimits(
    {
      returnDateOverrides: true,
      bypassBusyCalendarTimes: false,
      ...input,
      username: user.username,
      userId: user.id,
    },
    {
      user,
    }
  );
};
