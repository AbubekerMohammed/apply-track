import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { syncResponse } from "@/lib/email/sync-response";
import { syncUserInboxes } from "@/lib/email/sync-user";

// A sync fetches at most 150 Gmail messages, paced to stay under the quota.
export const maxDuration = 300;

export async function POST() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return syncResponse(await syncUserInboxes(session.user.id));
}
