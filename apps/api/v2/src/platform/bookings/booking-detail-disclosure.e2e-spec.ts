import { CAL_API_VERSION_HEADER, SUCCESS_STATUS, VERSION_2024_08_13 } from "@calcom/platform-constants";
import type { User } from "@calcom/prisma/client";
import { INestApplication } from "@nestjs/common";
import { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import type { Response } from "supertest";
import request from "supertest";
import { ApiKeysRepositoryFixture } from "test/fixtures/repository/api-keys.repository.fixture";
import { BookingsRepositoryFixture } from "test/fixtures/repository/bookings.repository.fixture";
import { EventTypesRepositoryFixture } from "test/fixtures/repository/event-types.repository.fixture";
import { UserRepositoryFixture } from "test/fixtures/repository/users.repository.fixture";
import { randomString } from "test/utils/randomString";
import { AppModule } from "@/app.module";
import { bootstrap } from "@/bootstrap";
import { PrismaModule } from "@/modules/prisma/prisma.module";
import { PrismaWriteService } from "@/modules/prisma/prisma-write.service";

/**
 * Spec for unauthenticated booking detail disclosure.
 * These assertions fail while booking detail routes return contact details,
 * form answers, and the host email to callers who are not the host.
 */
describe("Booking detail disclosure", () => {
  let app: INestApplication;
  let userRepositoryFixture: UserRepositoryFixture;
  let bookingsRepositoryFixture: BookingsRepositoryFixture;
  let eventTypesRepositoryFixture: EventTypesRepositoryFixture;
  let apiKeysRepositoryFixture: ApiKeysRepositoryFixture;
  let prismaWrite: PrismaWriteService;

  const suffix = randomString(12);
  const hostEmail = `disclosure-host-${suffix}@example.com`;
  const hiddenHostEmail = `disclosure-hidden-host-${suffix}@example.com`;
  const strangerEmail = `disclosure-stranger-${suffix}@example.com`;
  const attendeeEmail = `disclosure-attendee-${suffix}@example.com`;
  const guestEmail = `disclosure-guest-${suffix}@example.com`;
  const attendeePhone = "+15555501901";
  const guestPhone = "+15555501902";
  const smsNumber = "+15555501903";
  const hiddenSmsNumber = "+15555501904";
  const customAnswer = `custom-answer-${suffix}`;
  const hiddenCustomAnswer = `hidden-custom-${suffix}`;
  const seatAnswerA = `seat-answer-a-${suffix}`;
  const seatAnswerB = `seat-answer-b-${suffix}`;
  const recurringAnswer = `recurring-answer-${suffix}`;

  const regularUid = `disclosure-regular-${suffix}`;
  const hiddenUid = `disclosure-hidden-${suffix}`;
  const recurringUid = `disclosure-recurring-${suffix}`;
  const recurringSeriesUid = `disclosure-series-${suffix}`;
  const seatedUid = `disclosure-seated-${suffix}`;
  const seatUidA = `disclosure-seat-a-${suffix}`;
  const seatUidB = `disclosure-seat-b-${suffix}`;

  const regularMarkers = [hostEmail, attendeePhone, guestPhone, smsNumber, customAnswer];
  const hiddenMarkers = [hiddenHostEmail, hiddenSmsNumber, hiddenCustomAnswer];
  const recurringMarkers = [hostEmail, recurringAnswer];
  const seatedMarkers = [hostEmail, attendeePhone, guestPhone, seatAnswerA, seatAnswerB];

  let host: User;
  let hiddenHost: User;
  let stranger: User;
  let hostApiKey: string;
  let hiddenHostApiKey: string;
  let strangerApiKey: string;
  let publicEventTypeId: number;
  let hiddenEventTypeId: number;
  let seatedEventTypeId: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, PrismaModule],
    }).compile();

    userRepositoryFixture = new UserRepositoryFixture(moduleRef);
    bookingsRepositoryFixture = new BookingsRepositoryFixture(moduleRef);
    eventTypesRepositoryFixture = new EventTypesRepositoryFixture(moduleRef);
    apiKeysRepositoryFixture = new ApiKeysRepositoryFixture(moduleRef);
    prismaWrite = moduleRef.get(PrismaWriteService);

    host = await userRepositoryFixture.create({
      email: hostEmail,
      name: "Disclosure Host",
      username: `disclosure-host-${suffix}`,
    });
    hiddenHost = await userRepositoryFixture.create({
      email: hiddenHostEmail,
      name: "Hidden Disclosure Host",
      username: `disclosure-hidden-host-${suffix}`,
    });
    stranger = await userRepositoryFixture.create({
      email: strangerEmail,
      name: "Disclosure Stranger",
      username: `disclosure-stranger-${suffix}`,
    });

    hostApiKey = await createApiKey(host.id);
    hiddenHostApiKey = await createApiKey(hiddenHost.id);
    strangerApiKey = await createApiKey(stranger.id);

    publicEventTypeId = (
      await eventTypesRepositoryFixture.create(
        {
          title: `disclosure-public-${suffix}`,
          slug: `disclosure-public-${suffix}`,
          length: 30,
          hideOrganizerEmail: false,
        },
        host.id
      )
    ).id;

    hiddenEventTypeId = (
      await eventTypesRepositoryFixture.create(
        {
          title: `disclosure-hidden-${suffix}`,
          slug: `disclosure-hidden-${suffix}`,
          length: 30,
          hideOrganizerEmail: true,
        },
        hiddenHost.id
      )
    ).id;

    seatedEventTypeId = (
      await eventTypesRepositoryFixture.create(
        {
          title: `disclosure-seated-${suffix}`,
          slug: `disclosure-seated-${suffix}`,
          length: 30,
          hideOrganizerEmail: false,
          seatsPerTimeSlot: 4,
          seatsShowAttendees: true,
        },
        host.id
      )
    ).id;

    await bookingsRepositoryFixture.create({
      uid: regularUid,
      title: "Disclosure regular booking",
      startTime: new Date(Date.UTC(2031, 3, 2, 15, 0, 0)),
      endTime: new Date(Date.UTC(2031, 3, 2, 15, 30, 0)),
      smsReminderNumber: smsNumber,
      userPrimaryEmail: hostEmail,
      responses: {
        name: "Ada Attendee",
        email: attendeeEmail,
        companySecret: customAnswer,
      },
      metadata: { videoCallUrl: "https://example.com/disclosure-meeting" },
      user: { connect: { id: host.id } },
      eventType: { connect: { id: publicEventTypeId } },
      attendees: {
        create: [
          {
            name: "Ada Attendee",
            email: attendeeEmail,
            timeZone: "Europe/London",
            phoneNumber: attendeePhone,
          },
          {
            name: "Bea Guest",
            email: guestEmail,
            timeZone: "Europe/London",
            phoneNumber: guestPhone,
          },
        ],
      },
    });

    await bookingsRepositoryFixture.create({
      uid: hiddenUid,
      title: "Disclosure hidden organizer booking",
      startTime: new Date(Date.UTC(2031, 3, 3, 15, 0, 0)),
      endTime: new Date(Date.UTC(2031, 3, 3, 15, 30, 0)),
      smsReminderNumber: hiddenSmsNumber,
      userPrimaryEmail: hiddenHostEmail,
      responses: {
        name: "Ada Attendee",
        email: attendeeEmail,
        companySecret: hiddenCustomAnswer,
      },
      metadata: {},
      user: { connect: { id: hiddenHost.id } },
      eventType: { connect: { id: hiddenEventTypeId } },
      attendees: {
        create: [
          {
            name: "Ada Attendee",
            email: attendeeEmail,
            timeZone: "Europe/London",
            phoneNumber: attendeePhone,
          },
        ],
      },
    });

    await bookingsRepositoryFixture.create({
      uid: recurringUid,
      title: "Disclosure recurring booking",
      startTime: new Date(Date.UTC(2031, 3, 4, 15, 0, 0)),
      endTime: new Date(Date.UTC(2031, 3, 4, 15, 30, 0)),
      recurringEventId: recurringSeriesUid,
      smsReminderNumber: smsNumber,
      userPrimaryEmail: hostEmail,
      responses: {
        name: "Ada Attendee",
        email: attendeeEmail,
        companySecret: recurringAnswer,
      },
      metadata: {},
      user: { connect: { id: host.id } },
      eventType: { connect: { id: publicEventTypeId } },
      attendees: {
        create: [
          {
            name: "Ada Attendee",
            email: attendeeEmail,
            timeZone: "Europe/London",
            phoneNumber: attendeePhone,
          },
        ],
      },
    });

    const seatedBooking = await bookingsRepositoryFixture.create({
      uid: seatedUid,
      title: "Disclosure seated booking",
      startTime: new Date(Date.UTC(2031, 3, 5, 15, 0, 0)),
      endTime: new Date(Date.UTC(2031, 3, 5, 15, 30, 0)),
      smsReminderNumber: smsNumber,
      userPrimaryEmail: hostEmail,
      responses: {
        name: "Ada Attendee",
        email: attendeeEmail,
      },
      metadata: {},
      user: { connect: { id: host.id } },
      eventType: { connect: { id: seatedEventTypeId } },
      attendees: {
        create: [
          {
            name: "Ada Attendee",
            email: attendeeEmail,
            timeZone: "Europe/London",
            phoneNumber: attendeePhone,
          },
          {
            name: "Bea Guest",
            email: guestEmail,
            timeZone: "Europe/London",
            phoneNumber: guestPhone,
          },
        ],
      },
    });
    const seatedAttendees = await bookingsRepositoryFixture.getAttendeesByBookingId(seatedBooking.id);
    const ada = seatedAttendees.find((attendee) => attendee.email === attendeeEmail);
    const bea = seatedAttendees.find((attendee) => attendee.email === guestEmail);
    if (!ada || !bea) {
      throw new Error("Seated booking attendees were not created");
    }
    await prismaWrite.prisma.bookingSeat.create({
      data: {
        referenceUid: seatUidA,
        data: {
          responses: {
            name: "Ada Attendee",
            email: attendeeEmail,
            companySecret: seatAnswerA,
          },
        },
        booking: { connect: { id: seatedBooking.id } },
        attendee: { connect: { id: ada.id } },
      },
    });
    await prismaWrite.prisma.bookingSeat.create({
      data: {
        referenceUid: seatUidB,
        data: {
          responses: {
            name: "Bea Guest",
            email: guestEmail,
            companySecret: seatAnswerB,
          },
        },
        booking: { connect: { id: seatedBooking.id } },
        attendee: { connect: { id: bea.id } },
      },
    });

    app = moduleRef.createNestApplication();
    bootstrap(app as NestExpressApplication);
    await app.init();
  });

  afterAll(async () => {
    await bookingsRepositoryFixture.deleteAllBookings(host.id, hostEmail);
    await bookingsRepositoryFixture.deleteAllBookings(hiddenHost.id, hiddenHostEmail);
    await eventTypesRepositoryFixture.deleteAllUserEventTypes(host.id);
    await eventTypesRepositoryFixture.deleteAllUserEventTypes(hiddenHost.id);
    await userRepositoryFixture.delete(host.id);
    await userRepositoryFixture.delete(hiddenHost.id);
    await userRepositoryFixture.delete(stranger.id);
    await app.close();
  });

  async function createApiKey(userId: number): Promise<string> {
    const { keyString } = await apiKeysRepositoryFixture.createApiKey(userId, null);
    return `cal_test_${keyString}`;
  }

  function assertOmits(body: unknown, markers: string[]): void {
    const serialized = JSON.stringify(body);
    const found = markers.filter((marker) => serialized.includes(marker));
    expect(found).toEqual([]);
  }

  function assertIncludes(body: unknown, markers: string[]): void {
    const serialized = JSON.stringify(body);
    const missing = markers.filter((marker) => !serialized.includes(marker));
    expect(missing).toEqual([]);
  }

  function assertWithheld(response: Response, markers: string[], requestedUid?: string): void {
    expect([200, 401, 403, 404]).toContain(response.status);
    if (response.status !== 200) {
      return;
    }
    assertOmits(response.body, markers);
    if (requestedUid) {
      expect(JSON.stringify(response.body)).toContain(requestedUid);
    }
  }

  function assertReleased(
    response: Response,
    markers: string[],
    requestedUid: string,
    forbidden: string[]
  ): void {
    expect(response.status).toBe(200);
    expect(response.body.status).toEqual(SUCCESS_STATUS);
    expect(JSON.stringify(response.body)).toContain(requestedUid);
    assertIncludes(response.body, markers);
    assertOmits(response.body, forbidden);
  }

  describe("callers who are not the host", () => {
    it("withholds contact details when the version header is omitted", async () => {
      const response = await request(app.getHttpServer()).get(`/v2/bookings/${regularUid}`);

      assertWithheld(response, regularMarkers, regularUid);
    });

    it("withholds the host email when hide organizer email is enabled and the version header is omitted", async () => {
      const response = await request(app.getHttpServer()).get(`/v2/bookings/${hiddenUid}`);

      assertWithheld(response, hiddenMarkers, hiddenUid);
    });

    it("withholds contact details on the versioned booking route", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${regularUid}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertWithheld(response, [hostEmail, attendeePhone, guestPhone, customAnswer], regularUid);
    });

    it("withholds the host email on the versioned route when hide organizer email is enabled", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${hiddenUid}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertWithheld(response, [hiddenHostEmail, hiddenCustomAnswer], hiddenUid);
    });

    it("withholds contact details for a recurring series uid", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${recurringSeriesUid}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertWithheld(response, recurringMarkers, recurringUid);
    });

    it("withholds contact details for one occurrence when the version header is omitted", async () => {
      const response = await request(app.getHttpServer()).get(`/v2/bookings/${recurringUid}`);

      assertWithheld(response, [hostEmail, attendeePhone, smsNumber, recurringAnswer], recurringUid);
    });

    it("withholds contact details for one occurrence on the versioned route", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${recurringUid}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertWithheld(response, [hostEmail, recurringAnswer], recurringUid);
    });

    it("withholds contact details for a seated booking when the version header is omitted", async () => {
      const response = await request(app.getHttpServer()).get(`/v2/bookings/${seatedUid}`);

      assertWithheld(response, [hostEmail, attendeePhone, guestPhone, smsNumber], seatedUid);
    });

    it("withholds contact details for a seated booking on the versioned route", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${seatedUid}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertWithheld(response, [hostEmail, seatAnswerA, seatAnswerB], seatedUid);
    });

    it("withholds every seat's contact details when looking up a booking by seat uid", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/by-seat/${seatUidA}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertWithheld(response, seatedMarkers, seatedUid);
    });

    it("withholds form answers and the SMS number on the reschedule lookup", async () => {
      const response = await request(app.getHttpServer()).get(`/v2/bookings/${regularUid}/reschedule`);

      assertWithheld(response, [smsNumber, customAnswer], regularUid);
    });

    it("does not release another host's booking to an authenticated stranger", async () => {
      const me = await request(app.getHttpServer())
        .get("/v2/me")
        .set("Authorization", `Bearer ${strangerApiKey}`);
      expect(me.status).toBe(200);
      expect(JSON.stringify(me.body)).toContain(strangerEmail);
      expect(JSON.stringify(me.body)).not.toContain(hostEmail);

      const legacy = await request(app.getHttpServer())
        .get(`/v2/bookings/${regularUid}`)
        .set("Authorization", `Bearer ${strangerApiKey}`);
      assertWithheld(legacy, regularMarkers, regularUid);

      const versioned = await request(app.getHttpServer())
        .get(`/v2/bookings/${regularUid}`)
        .set("Authorization", `Bearer ${strangerApiKey}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);
      assertWithheld(versioned, [hostEmail, attendeePhone, guestPhone, customAnswer], regularUid);

      const hidden = await request(app.getHttpServer())
        .get(`/v2/bookings/${hiddenUid}`)
        .set("Authorization", `Bearer ${strangerApiKey}`);
      assertWithheld(hidden, hiddenMarkers, hiddenUid);
    });

    it("does not release reschedule details to an authenticated stranger", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${regularUid}/reschedule`)
        .set("Authorization", `Bearer ${strangerApiKey}`);

      assertWithheld(response, [smsNumber, customAnswer], regularUid);
    });

    it("does not release a seated booking to an authenticated stranger", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${seatedUid}`)
        .set("Authorization", `Bearer ${strangerApiKey}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertWithheld(response, [hostEmail, seatAnswerA, seatAnswerB], seatedUid);
    });

    it("does not release another seat's answers to an authenticated stranger", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/by-seat/${seatUidA}`)
        .set("Authorization", `Bearer ${strangerApiKey}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertWithheld(response, seatedMarkers, seatedUid);
    });

    it("does not release a recurring series to an authenticated stranger", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${recurringSeriesUid}`)
        .set("Authorization", `Bearer ${strangerApiKey}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertWithheld(response, recurringMarkers, recurringUid);
    });
  });

  describe("the booking host", () => {
    it("can read contact details for their own booking when the version header is omitted", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${regularUid}`)
        .set("Authorization", `Bearer ${hostApiKey}`);

      assertReleased(response, regularMarkers, regularUid, [
        hiddenHostEmail,
        hiddenCustomAnswer,
        seatAnswerB,
      ]);
    });

    it("can read contact details for their own booking on the versioned route", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${regularUid}`)
        .set("Authorization", `Bearer ${hostApiKey}`)
        .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13);

      assertReleased(response, [hostEmail, attendeePhone, guestPhone, customAnswer], regularUid, [
        hiddenHostEmail,
        seatAnswerB,
      ]);
    });

    it("can read their email when hide organizer email is enabled", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${hiddenUid}`)
        .set("Authorization", `Bearer ${hiddenHostApiKey}`);

      assertReleased(response, [hiddenHostEmail, hiddenCustomAnswer, hiddenSmsNumber], hiddenUid, [
        hostEmail,
        customAnswer,
      ]);
    });

    it("can read form answers and the SMS number on the reschedule lookup", async () => {
      const response = await request(app.getHttpServer())
        .get(`/v2/bookings/${regularUid}/reschedule`)
        .set("Authorization", `Bearer ${hostApiKey}`);

      assertReleased(response, [smsNumber, customAnswer], regularUid, [hiddenHostEmail, seatAnswerA]);
    });
  });
});
