import { createRoot } from "react-dom/client";
import { IncomingCallHost } from "@/components/IncomingCallHost";

/**
 * Mounts the real overlay with a mocked ring response, so the visual result can be
 * inspected (and screenshotted) without a Supabase project.
 *
 * The mock is the ONLY thing faked here: the component, its markup, its styles and its
 * state machine are the ones that ship. It responds with one ringing call, confirms the
 * POSTs it receives, and logs them so the test can prove the buttons reach the network.
 */
const received: string[] = [];

// /api/zenitsu/call/ring — GET returns one ringing call; POST records the action.
const realFetch = window.fetch;
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input.toString();

  if (url.includes("/api/zenitsu/call/ring") && (!init || init.method !== "POST")) {
    return new Response(
      JSON.stringify({
        call: {
          id: "11111111-1111-4111-8111-111111111111",
          status: "ringing",
          ring_reason: "New product published: NEXTVO Kettle",
          opening_message:
            "Sir, a new product has just been published on the NEXTVO storefront: NEXTVO Kettle. I wanted to keep you informed.",
          started_at: new Date().toISOString(),
          ring_expires_at: new Date(Date.now() + 45_000).toISOString(),
          product_name: "NEXTVO Kettle",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  if (url.includes("/api/zenitsu/call/ring") && init?.method === "POST") {
    const body = JSON.parse(String(init.body ?? "{}")) as { action?: string };
    received.push(body.action ?? "unknown");
    (window as unknown as { __received: string[] }).__received = received;
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  if (url.includes("/api/zenitsu/call/dispatch")) {
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }

  return realFetch(input, init);
};

const mount = document.getElementById("root");
if (mount) {
  createRoot(mount).render(<IncomingCallHost />);
}
