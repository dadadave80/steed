import { z } from "zod";

export type Action = "dispatch" | "report" | "inspect" | "propose-repair" | "prepare-proof";
export interface PlannerView {
  step: string;
  confirmedCount: number;
  remainingStroops: string;
  toolLimitStroops: string;
  actions: { id: string; action: Action }[];
}
export type Planner = (view: PlannerView, signal: AbortSignal) => Promise<unknown>;
const selection = z.strictObject({ step: z.uuid(), actionId: z.uuid() });
export type Mode = "Live AI planner" | "Deterministic fallback";

export async function selectAction(planner: Planner | undefined, view: PlannerView, timeoutMs: number) {
  const first = view.actions[0];
  if (!first) throw new Error("No authorized step");
  const fallback = { mode: "Deterministic fallback", action: first.action } as const;
  if (!planner) return fallback;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });
    const result = selection.safeParse(
      await Promise.race([planner(structuredClone(view), controller.signal), timeout]),
    );
    if (!result.success || result.data.step !== view.step) return fallback;
    const approved = view.actions.find((a) => a.id === result.data.actionId);
    return approved ? ({ mode: "Live AI planner", action: approved.action } as const) : fallback;
  } catch {
    // Never include provider output, model text or credentials in a run or in an error.
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

type Transport = (url: string, init: RequestInit) => Promise<Response>;
type GatewayOptions = {
  model: string;
  apiKey: string;
  allowRequest: () => boolean | Promise<boolean>;
  fetch?: Transport;
};
type LoopbackOptions = { model: string; origin: string; fetch?: Transport };

function chatPlanner(url: string, model: string, send: Transport, auth?: GatewayOptions): Planner {
  if (!/^[A-Za-z0-9_.:/-]{1,128}$/.test(model)) throw new Error("Invalid planner model ID");
  return async (view, signal) => {
    if (auth && (!auth.apiKey || !(await auth.allowRequest()))) return null;
    signal.throwIfAborted();
    const response = await send(url, {
      method: "POST",
      signal,
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      headers: {
        "content-type": "application/json",
        ...(auth ? { authorization: `Bearer ${auth.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        max_tokens: 160,
        stream: false,
        messages: [
          {
            role: "system",
            content:
              "Choose one allowed payment workflow action. Check the invoice before proposing repair. Reply only with JSON containing step and actionId copied from the current options. Never supply a payment argument.",
          },
          { role: "user", content: JSON.stringify(view) },
        ],
        response_format: { type: "json_object" },
      }),
    });
    const reader = response.body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let body = "",
      bytes = 0,
      done = false;
    try {
      if (!response.ok || Number(response.headers.get("content-length")) > 32768) return null;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 32768) return null;
        body += decoder.decode(chunk.value, { stream: true });
      }
      done = true;
      body += decoder.decode();
    } finally {
      if (!done) await reader.cancel();
      reader.releaseLock();
    }
    const result = z
      .object({
        choices: z.array(z.object({ message: z.object({ content: z.string().max(512) }) })).length(1),
      })
      .parse(JSON.parse(body));
    return JSON.parse(result.choices[0]?.message.content ?? "null");
  };
}

export function createGatewayPlanner(options: GatewayOptions): Planner {
  return chatPlanner(
    "https://ai-gateway.vercel.sh/v1/chat/completions",
    options.model,
    options.fetch ?? globalThis.fetch,
    options,
  );
}

/** Opt in to a loopback OpenAI-compatible server, including Ollama. Never forwards a remote token. */
export function createLocalPlanner(options: LoopbackOptions): Planner {
  const origin = new URL(options.origin);
  if (
    origin.origin !== options.origin ||
    origin.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
  )
    throw new Error("Set a loopback HTTP origin");
  return chatPlanner(
    `${origin.origin}/v1/chat/completions`,
    options.model,
    options.fetch ?? globalThis.fetch,
  );
}
