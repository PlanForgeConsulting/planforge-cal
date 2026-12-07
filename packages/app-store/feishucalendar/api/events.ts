import { isValidVerificationToken } from "@calcom/app-store/_utils/isValidVerificationToken";
import { HttpError } from "@calcom/lib/http-error";
import logger from "@calcom/lib/logger";
import { defaultHandler } from "@calcom/lib/server/defaultHandler";
import { defaultResponder } from "@calcom/lib/server/defaultResponder";
import prisma from "@calcom/prisma";
import type { NextApiRequest, NextApiResponse } from "next";
import { z } from "zod";
import { getAppKeys } from "../common";
import { sendPostMsg } from "../lib/BotService";

const log = logger.getSubLogger({ prefix: [`[feishu/api/events]`] });

const feishuKeysSchema = z.object({
  open_verification_token: z.string().min(1),
});

const eventEnvelopeSchema = z.object({
  token: z.string().optional(),
  type: z.string().optional(),
  challenge: z.string().optional(),
  header: z
    .object({
      token: z.string().optional(),
      event_type: z.string().optional(),
    })
    .optional(),
  event: z
    .object({
      type: z.string().optional(),
    })
    .optional(),
});

const appTicketEventsReqSchema = z.object({
  body: z.object({
    event: z.object({
      app_ticket: z.string().min(1),
    }),
  }),
});

const imMessageReceivedEventsReqSchema = z.object({
  body: z.object({
    header: z.object({
      tenant_key: z.string().min(1),
    }),
    event: z.object({
      sender: z.object({
        sender_id: z.object({
          open_id: z.string().min(1),
        }),
      }),
    }),
  }),
});

const p2pChatCreateEventsReqSchema = z.object({
  body: z.object({
    tenant_key: z.string().min(1),
    event: z.object({
      user: z.object({
        open_id: z.string().min(1),
      }),
    }),
  }),
});

async function postHandler(req: NextApiRequest, res: NextApiResponse) {
  log.debug("receive events", req.body);
  // Snapshot the event before any await so the token check and the action below read the same event.
  const body: unknown = structuredClone(req.body);
  const envelope = eventEnvelopeSchema.parse(body);
  const appKeys = await getAppKeys();
  const { open_verification_token } = feishuKeysSchema.parse(appKeys);

  // Schema 2.0 events carry the token in the header, schema 1.0 events in the body.
  const eventToken = envelope.header?.token ?? envelope.token;
  if (!isValidVerificationToken(eventToken, open_verification_token)) {
    throw new HttpError({ statusCode: 401, message: "Invalid verification token" });
  }

  // used for events handler binding in feishu open platform, see
  // https://open.larksuite.com/document/ukTMukTMukTM/uUTNz4SN1MjL1UzM?lang=en-US
  if (envelope.type === "url_verification") {
    log.debug("update token", body);
    return res.status(200).json({ challenge: envelope.challenge });
  }

  // used for receiving app_ticket, see
  // https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/application-v6/event/app_ticket-events
  if (envelope.event?.type === "app_ticket") {
    const {
      body: {
        event: { app_ticket: appTicket },
      },
    } = appTicketEventsReqSchema.parse({ body });

    await prisma.app.update({
      where: { slug: "feishu-calendar" },
      data: {
        keys: {
          ...appKeys,
          app_ticket: appTicket,
        },
      },
    });
    return res.status(200).json({ code: 0, msg: "success" });
  }

  // used for handle user at bot in feishu chat with cal.com connector bot, see
  // https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive
  if (envelope.header?.event_type === "im.message.receive_v1") {
    const {
      body: {
        header: { tenant_key: tenantKey },
        event: {
          sender: {
            sender_id: { open_id: senderOpenId },
          },
        },
      },
    } = imMessageReceivedEventsReqSchema.parse({ body });

    sendPostMsg(tenantKey, senderOpenId);

    return res.status(200).json({ code: 0, msg: "success" });
  }

  // used for handle user first talk with cal.com connector bot, see
  // https://open.larksuite.com/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/bot-events
  if (envelope.event?.type === "p2p_chat_create") {
    const {
      body: {
        tenant_key: tenantKey,
        event: {
          user: { open_id: senderOpenId },
        },
      },
    } = p2pChatCreateEventsReqSchema.parse({ body });

    sendPostMsg(tenantKey, senderOpenId);

    return res.status(200).json({ code: 0, msg: "success" });
  }
}

export default defaultHandler({
  POST: Promise.resolve({ default: defaultResponder(postHandler) }),
});
