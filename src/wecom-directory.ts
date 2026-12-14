import type { ConversationThread } from "@regenic/connector-contract";
import type { WeComImClient } from "./wecom-client";
import {
  pickedConversationNames,
  wecomKinds,
  wecomPickedConversationIds,
  wecomSelection,
} from "./wecom-config";
import {
  WECOM_SOURCE,
  type WeComChatMode,
  type WeComConversation,
} from "./wecom-message";
import { listWeComCliSessions, type WeComCliSession } from "./wecom-cli";
import { listWeComConversations } from "./wecom-inbox";
import {
  WECOM_RECENT_LIMIT,
  wecomConversationIdFromStreamKey,
} from "./wecom-streams";

export type WeComDiscover = "known" | "recent" | "full";

export async function resolveWeComConversationTargets(
  config: Record<string, unknown>,
  client: WeComImClient,
  options: {
    known?: WeComConversation[];
    discover?: WeComDiscover;
  } = {},
): Promise<WeComConversation[]> {
  if (wecomSelection(config) === "pick") {
    return fillPickedConversations(config, client);
  }
  const kinds = wecomKinds(config);
  const known = (options.known ?? []).filter((conversation) =>
    matchesKinds(conversation, kinds),
  );
  const discover = options.discover ?? "recent";
  if (discover === "known") {
    return known;
  }
  let listed: WeComConversation[] = [];
  try {
    listed = await client.listRecentConversations(kinds);
  } catch {
    return known;
  }
  const capped = discover === "recent" ? listed.slice(0, WECOM_RECENT_LIMIT) : listed;
  return mergeConversations(known, capped);
}

export function wecomConversationsFromThreads(
  threads: readonly ConversationThread[],
  sourceMatches: (thread: ConversationThread) => boolean,
): WeComConversation[] {
  return threads.flatMap((thread) => {
    if (thread.source !== WECOM_SOURCE || !sourceMatches(thread)) {
      return [];
    }
    return [{ conversation_id: thread.target }];
  });
}

export function wecomConversationsFromCatalog(
  members: readonly {
    stream_key: string;
    thread_id?: string;
    label?: string;
    kind?: string;
  }[],
): WeComConversation[] {
  return members.flatMap((member) => {
    const conversationId =
      wecomConversationIdFromStreamKey(member.stream_key) ??
      (member.thread_id?.startsWith(`${WECOM_SOURCE}:`)
        ? member.thread_id.slice(WECOM_SOURCE.length + 1)
        : undefined);
    if (!conversationId) {
      return [];
    }
    const name = member.label?.replace(/\s+/g, " ").trim();
    const kind =
      member.kind === "group" || member.kind === "p2p" ? member.kind : undefined;
    return [
      {
        conversation_id: conversationId,
        ...(name ? { name } : {}),
        ...(kind ? { chat_mode: kind } : {}),
      },
    ];
  });
}

async function fillPickedConversations(
  config: Record<string, unknown>,
  client: WeComImClient,
): Promise<WeComConversation[]> {
  const ids = wecomPickedConversationIds(config);
  const names = pickedConversationNames(config, ids);
  const cliNames = await cliNameMap();
  return ids.map((conversationId, index) => {
    const described = client.describeConversation(conversationId);
    const name = cliNames.get(conversationId) || names[index] || described?.name;
    return {
      conversation_id: conversationId,
      ...(name ? { name } : {}),
      ...(described?.chat_mode ? { chat_mode: described.chat_mode } : {}),
      ...(described?.peer_user_id ? { peer_user_id: described.peer_user_id } : {}),
    };
  });
}

async function cliNameMap(): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const session of await listWeComCliSessions()) {
    const name = session.chat_name?.replace(/\s+/g, " ").trim();
    if (name) {
      names.set(session.chat_id, name);
    }
  }
  return names;
}

export interface WeComCatalogConversationOption {
  value: string;
  label: { key: string; params: { name: string } };
  kind?: "group" | "p2p";
  title?: string;
}

/**
 * Options for the install picker.
 * Names come from `wecom-cli message aibot sessions list`.
 * The local inbox fills in chats the CLI did not return.
 * A second long connection would kick the one already running.
 */
export async function wecomCatalogConversationPage(input: {
  botId?: string;
  kinds?: readonly WeComChatMode[];
  query?: string;
  cursor?: string;
  limit?: number;
}): Promise<{ options: WeComCatalogConversationOption[]; next_cursor?: string }> {
  const botId = input.botId?.trim() ?? "";
  if (!botId) {
    return { options: [] };
  }
  const query = input.query?.trim().toLowerCase();
  const matched = mergeCliSessions(
    listWeComConversations(botId, input.kinds),
    await listWeComCliSessions(),
    input.kinds,
  ).filter((conversation) => {
    if (!query) {
      return true;
    }
    const name = conversation.name?.toLowerCase() ?? "";
    return name.includes(query) || conversation.conversation_id.toLowerCase().includes(query);
  });
  const offset = pageOffset(input.cursor);
  if (offset === undefined || offset > matched.length) {
    return { options: [] };
  }
  const limit = input.limit === undefined ? matched.length : pageLimit(input.limit);
  const next = offset + limit;
  return {
    options: matched.slice(offset, next).map(catalogConversationOption),
    ...(next < matched.length ? { next_cursor: String(next) } : {}),
  };
}

function mergeCliSessions(
  local: readonly WeComConversation[],
  sessions: readonly WeComCliSession[],
  kinds: readonly WeComChatMode[] | undefined,
): WeComConversation[] {
  const byId = new Map(local.map((conversation) => [
    conversation.conversation_id,
    { ...conversation },
  ]));
  const ordered: WeComConversation[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    const conversation = conversationFromCli(session, byId.get(session.chat_id));
    if (!conversation || (kinds && !matchesKinds(conversation, kinds))) {
      continue;
    }
    seen.add(conversation.conversation_id);
    ordered.push(conversation);
  }
  for (const conversation of local) {
    if (!seen.has(conversation.conversation_id)) {
      ordered.push(conversation);
    }
  }
  return ordered;
}

function conversationFromCli(
  session: WeComCliSession,
  local: WeComConversation | undefined,
): WeComConversation | undefined {
  const conversationId = session.chat_id.trim();
  if (!conversationId) {
    return undefined;
  }
  const name = session.chat_name?.replace(/\s+/g, " ").trim() || local?.name;
  const chatMode = session.chat_type === "single"
    ? "p2p"
    : session.chat_type === "group"
      ? "group"
      : local?.chat_mode;
  return {
    conversation_id: conversationId,
    ...(name ? { name } : {}),
    ...(chatMode ? { chat_mode: chatMode } : {}),
    ...(local?.peer_user_id ? { peer_user_id: local.peer_user_id } : {}),
  };
}

function catalogConversationOption(conversation: WeComConversation): WeComCatalogConversationOption {
  const title = conversation.name?.replace(/\s+/g, " ").trim();
  const name = title || conversation.conversation_id;
  const p2p = conversation.chat_mode === "p2p";
  const group = conversation.chat_mode === "group";
  return {
    value: conversation.conversation_id,
    label: {
      key: p2p ? "option.conversation.p2p" : "option.conversation.group",
      params: { name },
    },
    ...(p2p || group ? { kind: p2p ? "p2p" : "group" } : {}),
    ...(title ? { title } : {}),
  };
}

function pageOffset(cursor: string | undefined): number | undefined {
  if (cursor === undefined || cursor === "") {
    return 0;
  }
  if (!/^(0|[1-9]\d*)$/.test(cursor)) {
    return undefined;
  }
  const offset = Number(cursor);
  return Number.isSafeInteger(offset) ? offset : undefined;
}

function pageLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) {
    return 50;
  }
  return Math.min(limit, 100);
}

function matchesKinds(
  conversation: WeComConversation,
  kinds: readonly WeComChatMode[],
): boolean {
  return !conversation.chat_mode || kinds.includes(conversation.chat_mode);
}

function mergeConversations(
  known: readonly WeComConversation[],
  extra: readonly WeComConversation[],
): WeComConversation[] {
  const byId = new Map<string, WeComConversation>();
  for (const conversation of [...known, ...extra]) {
    const conversationId = conversation.conversation_id.trim();
    if (!conversationId) {
      continue;
    }
    const prev = byId.get(conversationId);
    const name = conversation.name?.replace(/\s+/g, " ").trim() || prev?.name;
    byId.set(conversationId, {
      conversation_id: conversationId,
      ...(name ? { name } : {}),
      chat_mode: conversation.chat_mode ?? prev?.chat_mode,
      ...(conversation.peer_user_id || prev?.peer_user_id
        ? { peer_user_id: conversation.peer_user_id ?? prev?.peer_user_id }
        : {}),
    });
  }
  return [...byId.values()];
}
