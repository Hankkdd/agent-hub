/** Shared formatting and best-effort transport for task and deploy notifications. */
export interface DiscordDelivery {
  webhook: string;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

export async function sendDiscord(options: DiscordDelivery, content: string, loud: boolean, mention?: string): Promise<boolean> {
  const user = /^\d{1,20}$/.test(mention ?? "") ? mention : undefined;
  const log = options.log ?? ((message: string) => console.warn(message));
  try {
    const response = await (options.fetch ?? fetch)(options.webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content,
        ...(loud ? {} : { flags: 4096 }),
        allowed_mentions: loud && user ? { parse: [], users: [user] } : { parse: [] },
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: "manual",
    });
    if (response.ok) return true;
    log(`Discord notification failed: HTTP ${response.status}`);
  } catch {
    // Fetch errors and response bodies can contain the secret webhook URL.
    log("Discord notification failed: no HTTP status");
  }
  return false;
}

export function descriptionLine(label: string, value: string, limit = 1999): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text ? `${label}：${truncate(text, limit)}` : "";
}

export function notificationContent(lines: string[], links: string[]): string {
  const suffix = links.filter(Boolean).map((line) => `\n${line}`).join("");
  return truncate(lines.filter(Boolean).join("\n"), 1999 - suffix.length) + suffix;
}

export function isDiscordWebhook(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.origin === "https://discord.com" || url.origin === "https://discordapp.com")
      && !url.username && !url.password && url.pathname.startsWith("/api/webhooks/");
  } catch {
    return false;
  }
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value;
  // Avoid splitting a surrogate pair when a title or reason includes a character outside the BMP.
  return value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}
