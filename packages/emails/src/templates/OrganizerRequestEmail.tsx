import { OrganizerRequestEmailV2 } from "./OrganizerRequestEmailV2";
import type { OrganizerScheduledEmail } from "./OrganizerScheduledEmail";

export const OrganizerRequestEmail = (props: React.ComponentProps<typeof OrganizerScheduledEmail>) => (
  <OrganizerRequestEmailV2 {...props} />
);
