import { getServerSession } from "@calcom/features/auth/lib/getServerSession";
import type { GetBookingType } from "@calcom/features/bookings/lib/get-booking";
import { getBookingForReschedule, getMultipleDurationValue } from "@calcom/features/bookings/lib/get-booking";
import { EventRepository } from "@calcom/features/eventtypes/repositories/EventRepository";
import { HashedLinkService } from "@calcom/features/hashedLink/lib/service/HashedLinkService";
import {
  shouldHideBrandingForTeamEvent,
  shouldHideBrandingForUserEvent,
} from "@calcom/features/profile/lib/hideBranding";
import { UserRepository } from "@calcom/features/users/repositories/UserRepository";
import slugify from "@calcom/lib/slugify";
import prisma from "@calcom/prisma";
import { RedirectType } from "@calcom/prisma/enums";
import type { UserProfile } from "@calcom/types/UserProfile";
import { getRedirectWithOriginAndSearchString } from "@lib/handleOrgRedirect";
import type { inferSSRProps } from "@lib/types/inferSSRProps";
import type { EmbedProps } from "app/WithEmbedSSR";
import type { GetServerSidePropsContext } from "next";
import { z } from "zod";

export type PageProps = inferSSRProps<typeof getServerSideProps> & EmbedProps;

async function getUserPageProps(context: GetServerSidePropsContext) {
  const session = await getServerSession({ req: context.req });
  const { link, slug } = paramsSchema.parse(context.params);
  const { rescheduleUid, duration: queryDuration } = context.query;
  const currentOrgDomain = null;
  const isValidOrgDomain = false;
  const org = isValidOrgDomain ? currentOrgDomain : null;

  let name: string;
  let hideBranding = false;

  const notFound = {
    notFound: true,
  } as const;

  // Use centralized validation logic to avoid duplication
  const hashedLinkService = new HashedLinkService();
  try {
    await hashedLinkService.validate(link);
  } catch (_error) {
    // Link is expired, invalid, or doesn't exist
    return notFound;
  }

  // If validation passes, fetch the complete data needed for rendering
  const hashedLink = await hashedLinkService.findLinkWithDetails(link);

  if (!hashedLink) {
    return notFound;
  }

  const username = hashedLink.eventType.users[0]?.username;
  const profileUsername = hashedLink.eventType.users[0]?.profiles[0]?.username;

  if (hashedLink.eventType.team) {
    name = hashedLink.eventType.team.slug || "";
    hideBranding = shouldHideBrandingForTeamEvent({
      eventTypeId: hashedLink.eventTypeId,
      team: hashedLink.eventType.team,
    });
  } else {
    if (!username) {
      return notFound;
    }

    // Get just the origin and searchString from the redirect to ensure that we don't redirect to a URL that exposes the real path to book the user for any other events \
    // This is important for a private booking link
    // e.g. http://app.cal.com/d/sgdthj8mu4nsLNTYi3fW2p/demo -> should redirect to -> http://acme.cal.com/d/sgdthj8mu4nsLNTYi3fW2p/demo and not to http://acme.cal.com/john/demo(which exposes the real path to book the user for any other events)
    const redirectWithOriginAndSearchString = await getRedirectWithOriginAndSearchString({
      slugs: [username],
      redirectType: RedirectType.User,
      context,
      currentOrgDomain: isValidOrgDomain ? currentOrgDomain : null,
    });

    if (redirectWithOriginAndSearchString) {
      return {
        redirect: {
          permanent: false,
          // App Router doesn't have access to the current path directly, so we build it manually
          destination: `${redirectWithOriginAndSearchString.origin ?? ""}/d/${link}/${slug}${
            redirectWithOriginAndSearchString.searchString
          }`,
        },
      };
    }

    name = profileUsername || username;

    const userRepo = new UserRepository(prisma);
    const [user] = await userRepo.findUsersByUsername({
      usernameList: [name],
      orgSlug: org,
    });

    if (!user) {
      return notFound;
    }

    hideBranding = shouldHideBrandingForUserEvent({
      eventTypeId: hashedLink.eventTypeId,
      owner: user,
    });
  }

  let booking: GetBookingType | null = null;
  if (rescheduleUid) {
    booking = await getBookingForReschedule(`${rescheduleUid}`, session?.user?.id);
  }

  const isTeamEvent = !!hashedLink.eventType?.team?.id;

  const eventData = await EventRepository.getPublicEvent(
    {
      username: name,
      eventSlug: slug,
      isTeamEvent,
      org,
      fromRedirectOfNonOrgLink: context.query.orgRedirection === "true",
    },
    session?.user?.id
  );

  // The link only authorizes its own event type; a different slug in the URL must not load another event of the same host.
  // Dynamic group events (the only ones without top-level bookerLayouts) never match an event type id.
  if (!eventData || eventData.id !== hashedLink.eventTypeId || !("bookerLayouts" in eventData)) {
    return notFound;
  }

  const privateEventData = withoutAccountIdentifiers(eventData);

  const useApiV2 = false;

  return {
    props: {
      useApiV2,
      eventData: privateEventData,
      entity: privateEventData.entity,
      duration: getMultipleDurationValue(
        privateEventData.metadata?.multipleDuration,
        queryDuration,
        privateEventData.length
      ),
      durationConfig: privateEventData.metadata?.multipleDuration ?? [],
      booking: booking?.user ? { ...booking, user: { ...booking.user, username: null } } : booking,
      slug,
      isBrandingHidden: hideBranding,
      // Sending the team event from the server, because this template file
      // is reused for both team and user events.
      isTeamEvent,
      hashedLink: hashedLink?.link,
    },
  };
}

const paramsSchema = z.object({ link: z.string(), slug: z.string().transform((s) => slugify(s)) });

type PublicEvent = Extract<
  NonNullable<Awaited<ReturnType<typeof EventRepository.getPublicEvent>>>,
  { bookerLayouts: unknown }
>;

// Users enriched with their profile carry the username in three places: the user, the profile and nonProfileUsername.
function withoutUserIdentifiers<T extends { username: string | null; profile: UserProfile }>(user: T) {
  return {
    ...user,
    username: null,
    nonProfileUsername: null,
    profile: { ...user.profile, username: "" },
  };
}

// A private link exists so its recipient cannot tell which account it belongs to. Usernames and team slugs
// each open a public page listing the host's other events, so none of them may reach the browser.
function withoutAccountIdentifiers(eventData: PublicEvent): PublicEvent {
  return {
    ...eventData,
    owner: eventData.owner ? withoutUserIdentifiers(eventData.owner) : null,
    subsetOfHosts: eventData.subsetOfHosts.map((host) => ({
      ...host,
      user: withoutUserIdentifiers(host.user),
    })),
    hosts: eventData.hosts?.map((host) => ({ ...host, user: withoutUserIdentifiers(host.user) })),
    subsetOfUsers: eventData.subsetOfUsers.map(withoutUserIdentifiers),
    users: eventData.users?.map(withoutUserIdentifiers),
    team: eventData.team ? { ...eventData.team, slug: null, metadata: null } : null,
    profile: { ...eventData.profile, username: null },
    entity: { ...eventData.entity, teamSlug: null },
  };
}

// Booker page fetches a tiny bit of data server side, to determine early
// whether the page should show an away state or dynamic booking not allowed.
export const getServerSideProps = async (context: GetServerSidePropsContext) => {
  return await getUserPageProps(context);
};
