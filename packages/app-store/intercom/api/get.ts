import { WEBAPP_URL } from "@calcom/lib/constants";
import type { NextApiRequest, NextApiResponse } from "next";

const DNS_HOSTNAME_REGEX = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

// JSON string literal that cannot end the surrounding <script> element or the JS string.
function toInlineScriptString(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function toCalLink(parsedUrl: URL): string {
  return (parsedUrl.pathname + parsedUrl.search).replace(/^\/+/, "");
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === "POST") {
    const url = req.query.url;

    if (!url || typeof url !== "string")
      return res.status(400).json({ message: "Missing URL in query parameters" });

    let origin: string;
    let calLink: string;

    if (/^https?:\/\//i.test(url)) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        return res.status(400).json({ message: "Invalid URL format" });
      }
      const hostname = parsedUrl.hostname.toLowerCase();
      const isCalHostname = hostname === "cal.com" || hostname.endsWith(".cal.com");

      if (!isCalHostname || !DNS_HOSTNAME_REGEX.test(hostname)) {
        return res.status(400).json({ message: "URL must be for cal.com or a subdomain of cal.com" });
      }
      origin = parsedUrl.origin;
      calLink = toCalLink(parsedUrl);
    } else {
      const appOrigin = new URL(WEBAPP_URL).origin;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url.replace(`${WEBAPP_URL}/`, ""), `${appOrigin}/`);
      } catch {
        return res.status(400).json({ message: "Invalid URL format" });
      }
      if (parsedUrl.origin !== appOrigin) {
        return res.status(400).json({ message: "Booking link must be a path on this app" });
      }
      origin = appOrigin;
      calLink = toCalLink(parsedUrl);
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");

    // Generate HTML with embedded Cal component
    const htmlResponse = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Cal.diy</title>
          <meta charset="UTF-8" />
          <script src="https://s3.amazonaws.com/intercom-sheets.com/messenger-sheet-library.latest.js"></script>
        </head>

        <body>
          <!-- Cal inline embed code begins -->
          <div style="width: 100%; height: 100%; overflow: auto" id="my-cal-inline"></div>
          <script type="text/javascript">
            (function (C, A, L) {
              let p = function (a, ar) { a.q.push(ar); };
              let d = C.document;
              C.Cal =
                C.Cal ||
                function () {
                  let cal = C.Cal;
                  let ar = arguments;
                  if (!cal.loaded) {
                    cal.ns = {};
                    cal.q = cal.q || [];
                    d.head.appendChild(d.createElement("script")).src = A;
                    cal.loaded = true;
                  }
                  if (ar[0] === L) {
                    const api = function () { p(api, arguments); };
                    const namespace = ar[1];
                    api.q = api.q || [];
                    if (typeof namespace === "string") {
                      cal.ns[namespace] = cal.ns[namespace] || api;
                      p(cal.ns[namespace], ar);
                      p(cal, ["initNamespace", namespace]);
                    } else p(cal, ar);
                    return;
                  }
                  p(cal, ar);
                };
            })(window, "https://app.cal.com/embed/embed.js", "init");

            Cal("init", { origin: ${toInlineScriptString(origin)} });

            Cal("inline", {
              elementOrSelector: "#my-cal-inline",
              calLink: ${toInlineScriptString(calLink)},
              config: {
                theme: "light",
              },
            });
           
           Cal("on", {
              action: "bookingSuccessful",
              callback: (e) => {
                console.log("bookingSuccessful", e)
                try { 
                  INTERCOM_MESSENGER_SHEET_LIBRARY.submitSheet(e.detail.data)
                } catch(error) {
                  console.log("Error Intercom sheet", error)
                }
              }
            });

          </script>
          <!-- Cal inline embed code ends -->
        </body>
      </html>
    `;

    res.status(200).send(htmlResponse);
  } else {
    res.status(405).end(); // Method Not Allowed
  }
}
