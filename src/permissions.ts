export const CORE_READ_TOOLS = Object.freeze([
  "connection_status",
  "recent_messages",
  "list_chats",
  "list_messages",
  "search_messages",
  "search_contacts",
  "message_context",
] as const);

export const EXTENDED_READ_TOOLS = Object.freeze([
  "get_media",
  "contact_info",
  "group_info",
  "list_calls",
  "message_receipts",
  "poll_results",
  "get_profile_picture",
  "list_status_updates",
] as const);

export const FULL_ACCESS_TOOLS = Object.freeze([
  "check_number",
  "fetch_older_messages",
  "create_group",
  "delete_message",
  "edit_message",
  "forward_message",
  "group_invite_link",
  "leave_group",
  "mark_read",
  "post_status",
  "react",
  "reject_call",
  "send_contact",
  "send_location",
  "send_media",
  "send_message",
  "send_poll",
  "set_chat_state",
  "set_disappearing_timer",
  "set_group_info",
  "update_group_members",
] as const);

export type PermissionLevel =
  | "core"
  | "extended"
  | "full";

const coreTools = new Set<string>(
  CORE_READ_TOOLS
);

const extendedTools = new Set<string>([
  ...CORE_READ_TOOLS,
  ...EXTENDED_READ_TOOLS,
]);

const fullTools = new Set<string>([
  ...CORE_READ_TOOLS,
  ...EXTENDED_READ_TOOLS,
  ...FULL_ACCESS_TOOLS,
]);

const LEVELS = [
  "core",
  "extended",
  "full",
] as const;

export function getAllowedTools(
  level: PermissionLevel
): string[] {
  switch (level) {
    case "core":
      return [...coreTools];
    case "extended":
      return [...extendedTools];
    case "full":
      return [...fullTools];
    default:
      return [];
  }
}

export function isToolAllowed(
  name: string,
  level: PermissionLevel
): boolean {
  return getAllowedTools(level).includes(name);
}

export function filterTools<
  T extends { name: string }
>(
  tools: readonly T[],
  level: PermissionLevel
): T[] {
  return tools.filter(
    tool => isToolAllowed(tool.name, level)
  );
}

export function permissionFromScopes(
  scopes: readonly string[]
): PermissionLevel | null {
  if (scopes.includes("whatsapp:full")) {
    return "full";
  }

  if (scopes.includes("whatsapp:extended")) {
    return "extended";
  }

  if (scopes.includes("whatsapp:read")) {
    return "core";
  }

  return null;
}

// The lower of two levels, or null when one of them is not a level.
export function capPermission(
  first: PermissionLevel,
  second: PermissionLevel
): PermissionLevel | null {
  const firstRank = LEVELS.indexOf(first);
  const secondRank = LEVELS.indexOf(second);

  if (firstRank < 0 || secondRank < 0) {
    return null;
  }

  return LEVELS[Math.min(firstRank, secondRank)] ?? null;
}

export function effectivePermission(
  account: PermissionLevel,
  scopes: readonly string[]
): PermissionLevel | null {
  const granted = permissionFromScopes(scopes);

  if (!granted) return null;

  return capPermission(account, granted);
}
