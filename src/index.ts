import { messageAttachments, retrieveAttachment, type SourceAttachment } from "./attachments.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface AtlasTask {
  id: string;
  title: string;
  description: string;
  urls: string[];
  status: string;
}

interface AtlasUser {
  id: string;
  email: string;
  name: string;
}

interface TaskSourceResolvedRef {
  provider: string;
  externalObjectType?: string;
  externalObjectId: string;
  externalUrl?: string;
  externalTitle?: string;
  externalStatus?: string;
  metadata?: unknown;
}

interface TaskSourceThreadMessage {
  attachments?: SourceAttachment[];
  id?: string;
  sender?: string;
  text: string;
  html?: string;
  date?: string;
  link?: string;
  outgoing?: boolean;
  // Set on staff-only internal notes so readers never mistake them for customer-visible messages.
  internal?: boolean;
  visibility?: "internal";
  type?: string;
}

interface TaskSourceThread {
  title?: string;
  messages: TaskSourceThreadMessage[];
  raw?: unknown;
  // Whether staff-only internal notes are part of `messages`, and how many were left out.
  includeInternalNotes?: boolean;
  omittedInternalNoteCount?: number;
}

interface TaskSourceProvider {
  id: string;
  name?: string;
  automation?: {
    markCompleteOnTaskComplete?: boolean;
    postCompletionReplyOnTaskComplete?: boolean;
  };
  resolveUrl: (input: { url: string; task?: AtlasTask | null; user?: AtlasUser }) => Promise<TaskSourceResolvedRef | null>;
  fetchThread: (input: { ref: TaskSourceResolvedRef; task: AtlasTask; user: AtlasUser }) => Promise<TaskSourceThread | null>;
  postCompletionReply: (input: { ref: TaskSourceResolvedRef; task: AtlasTask; user: AtlasUser; message: string }) => Promise<unknown>;
  sendReply: (input: { ref: TaskSourceResolvedRef; task: AtlasTask; user: AtlasUser; message: string; recipientEmail?: string }) => Promise<HelpdeskWriteResult>;
  addInternalNote: (input: { ref: TaskSourceResolvedRef; task: AtlasTask; user: AtlasUser; message: string }) => Promise<HelpdeskWriteResult>;
  setTicketStatus: (input: { ref: TaskSourceResolvedRef; task: AtlasTask; user: AtlasUser; status: HelpdeskTicketStatus }) => Promise<HelpdeskStatusResult>;
  fetchAttachment: (input: { ref: TaskSourceResolvedRef; task: AtlasTask; user: AtlasUser; messageId: string; attachmentId: string }) => Promise<{ attachment: SourceAttachment; data: Buffer }>;
  markComplete: (input: { ref: TaskSourceResolvedRef; task: AtlasTask; user: AtlasUser; draft?: string; replyPosted: boolean }) => Promise<unknown>;
}

// Outcome of an agent-requested Help Desk write. `uncertain` means the write may have
// reached Help Desk but could not be confirmed; callers must not retry it blindly.
interface HelpdeskWriteResult {
  kind: "reply" | "note";
  status: "verified" | "uncertain";
  conversationId: string;
  recipientEmail?: string;
  messageId?: string;
}

// Statuses offered by the Help Desk web app's status menu (conversations.updateConversationStatus).
const ticketStatuses = ["active", "pending", "closed", "archived"] as const;
type HelpdeskTicketStatus = typeof ticketStatuses[number];

// Outcome of an agent-requested status change, verified by re-reading the conversation.
interface HelpdeskStatusResult {
  kind: "status";
  status: "verified" | "uncertain";
  conversationId: string;
  requestedStatus: HelpdeskTicketStatus;
  previousStatus?: string;
  observedStatus?: string;
  changed: boolean;
}

function ticketStatus(value: unknown): HelpdeskTicketStatus {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!(ticketStatuses as readonly string[]).includes(normalized)) {
    throw new Error("The status must be one of: " + ticketStatuses.join(", ") + ". Nothing was changed.");
  }
  return normalized as HelpdeskTicketStatus;
}

const providerId = "lso-helpdesk";
const defaultTrpcBaseUrl = "https://hd-api.lowstresstrading.com/trpc";
const defaultWorkspaceId = "LST";
const completeStatus = "closed";
const conversationUrlPattern = /^https?:\/\/hd\.lowstresstrading\.com\/([^/]+)\/dashboard\/conversation\/([^/?#]+)/i;
let cachedAccessToken: string | null = null;

function loadLocalEnv() {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const envPath = path.resolve(moduleDir, "..", ".env");

  if (!existsSync(envPath)) {
    return;
  }

  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const equalsIndex = trimmed.indexOf("=");

    if (equalsIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, equalsIndex).trim();
    const value = trimmed.slice(equalsIndex + 1).trim().replace(/^['"]|['"]$/g, "");

    process.env[key] ??= value;
  }
}

loadLocalEnv();

function env(name: string, fallback = "") {
  return process.env[name]?.trim() || fallback;
}

function configuredToken() {
  return env("LSO_HD_ACCESS_TOKEN") || env("LSO_HD_API_TOKEN");
}

function passcode() {
  return env("LSO_HD_PASSCODE") || env("LSO_HD_PASSWORD");
}

function hasLoginCredentials() {
  return Boolean(env("LSO_HD_PHONE") && passcode());
}

async function accessToken(forceLogin = false) {
  const value = configuredToken();

  if (value && !forceLogin) {
    return value;
  }

  if (cachedAccessToken && !forceLogin) {
    return cachedAccessToken;
  }

  const phone = env("LSO_HD_PHONE");
  const password = passcode();

  if (!phone || !password) {
    throw new Error("Set LSO_HD_ACCESS_TOKEN, or set LSO_HD_PHONE and LSO_HD_PASSCODE for lso-helpdesk login.");
  }

  cachedAccessToken = await login(phone, password);
  return cachedAccessToken;
}

function trpcBaseUrl() {
  return env("LSO_HD_TRPC_URL", env("LSO_HD_BASE_URL", defaultTrpcBaseUrl)).replace(/\/+$/, "");
}

function workspaceIdFromUrl(url: string) {
  try {
    const parsed = new URL(url);
    const workspace = parsed.pathname.split("/").filter(Boolean)[0];
    return workspace ? workspace.toUpperCase() : undefined;
  } catch {
    return undefined;
  }
}

function conversationIdFromUrl(url: string) {
  const match = conversationUrlPattern.exec(url);
  const conversationId = match?.[2] ?? match?.[1];

  return conversationId ? decodeURIComponent(conversationId) : null;
}

function workspaceId(input?: { url?: string; ref?: TaskSourceResolvedRef }) {
  const metadata = asRecord(input?.ref?.metadata);
  return stringValue(metadata.workspaceId)
    ?? (input?.url ? workspaceIdFromUrl(input.url) : undefined)
    ?? defaultWorkspaceId;
}

async function trpcHeaders(authenticated: boolean, forceLogin = false) {
  return {
    accept: "application/json",
    ...(authenticated ? { authorization: `Bearer ${await accessToken(forceLogin)}` } : {})
  };
}

function trpcInput(input: unknown) {
  return env("LSO_HD_TRPC_INPUT_FORMAT", "raw") === "json" ? { json: input } : input;
}

async function trpcRequest(path: string, init: RequestInit, url = `${trpcBaseUrl()}/${path}`, options?: { authenticated?: boolean; forceLogin?: boolean; retriedAuth?: boolean }) {
  const authenticated = options?.authenticated ?? true;
  const response = await fetch(url, {
    ...init,
    headers: {
      ...await trpcHeaders(authenticated, options?.forceLogin),
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {})
    }
  });
  const text = await response.text();
  const payload = text ? JSON.parse(text) as unknown : null;

  if (response.status === 401 && authenticated && !options?.retriedAuth && hasLoginCredentials()) {
    cachedAccessToken = null;

    return trpcRequest(path, init, url, {
      ...options,
      forceLogin: true,
      retriedAuth: true
    });
  }

  if (!response.ok) {
    throw new Error(`LSO helpdesk ${path} returned ${response.status}: ${text || response.statusText}`);
  }

  return unwrapTrpcResponse(payload);
}

async function trpcQuery<T>(path: string, input: unknown, options?: { authenticated?: boolean }): Promise<T> {
  const url = new URL(`${trpcBaseUrl()}/${path}`);
  url.searchParams.set("input", JSON.stringify(trpcInput(input)));

  return trpcRequest(path, {
    method: "GET",
    signal: AbortSignal.timeout(Number(env("LSO_HD_TIMEOUT_MS", "30000")))
  }, url.href, options) as Promise<T>;
}

async function trpcMutate<T>(path: string, input: unknown, options?: { authenticated?: boolean }): Promise<T> {
  return trpcRequest(path, {
    method: "POST",
    body: JSON.stringify(trpcInput(input)),
    signal: AbortSignal.timeout(Number(env("LSO_HD_TIMEOUT_MS", "30000")))
  }, undefined, options) as Promise<T>;
}

function unwrapTrpcResponse(payload: unknown) {
  const record = asRecord(payload);
  const result = asRecord(record.result);
  const data = asRecord(result.data);

  if ("json" in data) {
    return data.json;
  }

  if ("data" in result) {
    return result.data;
  }

  return payload;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function arrayValue(value: unknown) {
  return Array.isArray(value) ? value : [];
}

async function login(phone: string, password: string) {
  const check = await trpcQuery<Record<string, unknown>>("auth.checkPhone", { phone }, { authenticated: false });
  const exists = Boolean(check.exists);
  const payload = exists
    ? await trpcMutate<Record<string, unknown>>("auth.login", { phone, password }, { authenticated: false })
    : await trpcQuery<Record<string, unknown>>("users.doLogin", { phone, password }, { authenticated: false });
  const user = asRecord(payload.user);
  const token = stringValue(user.accessToken);

  if (!token) {
    throw new Error("LSO helpdesk login did not return user.accessToken.");
  }

  return token;
}

function stripHtml(value: string) {
  return value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function idString(value: unknown) {
  if (typeof value === "string") {
    return value;
  }

  if (value && typeof value === "object" && "toString" in value && typeof value.toString === "function") {
    return value.toString();
  }

  return undefined;
}

interface ConversationPayload {
  conversation?: unknown;
  contact?: unknown;
  messages?: unknown;
}

async function getConversation(conversationId: string, workspaceId: string) {
  return trpcQuery<ConversationPayload>("conversations.getConversation", {
    conversationId,
    workspaceId
  });
}

async function getCurrentUser() {
  const fallbackUid = env("LSO_HD_AGENT_UID");
  const fallbackName = env("LSO_HD_AGENT_NAME", "ATLAS");

  if (fallbackUid) {
    return {
      uid: fallbackUid,
      name: fallbackName
    };
  }

  const token = await accessToken();
  const user = await trpcQuery<Record<string, unknown>>("users.getUser", {
    socialLairToken: token
  });

  return {
    uid: stringValue(user.uid) ?? stringValue(user._id) ?? stringValue(user.id) ?? fallbackUid ?? "",
    name: stringValue(user.name) ?? stringValue(user.email) ?? fallbackName
  };
}

function conversationTitle(conversation: Record<string, unknown>) {
  return stringValue(conversation.title)
    ?? stringValue(conversation.subject)
    ?? stringValue(conversation._id);
}

function conversationStatus(conversation: Record<string, unknown>) {
  return stringValue(conversation.status);
}

function contactEmails(contact: Record<string, unknown>) {
  return arrayValue(contact.emails).filter((email): email is string => typeof email === "string" && email.includes("@"));
}

function messageSender(message: Record<string, unknown>, contact: Record<string, unknown>) {
  return stringValue(message.sentByUserName)
    ?? stringValue(message.sender)
    ?? stringValue(message.from)
    ?? stringValue(contact.name)
    ?? contactEmails(contact)[0];
}

function messageHtml(message: Record<string, unknown>) {
  return stringValue(message.html)
    ?? stringValue(message.bodyHtml)
    ?? stringValue(asRecord(message.rawWebhookData)["body-html"]);
}

function messageText(message: Record<string, unknown>) {
  return stringValue(message.text)
    ?? stringValue(message.body)
    ?? stringValue(asRecord(message.rawWebhookData)["body-plain"])
    ?? (messageHtml(message) ? stripHtml(messageHtml(message) ?? "") : undefined);
}

const internalNoteLabel = "[INTERNAL STAFF NOTE - not visible to the student; never quote to students]";

// Internal notes are included by default; set LSO_HD_INCLUDE_INTERNAL_NOTES=false to exclude them.
function includeInternalNotes() {
  return env("LSO_HD_INCLUDE_INTERNAL_NOTES", "true").toLowerCase() !== "false";
}

function isInternalNote(record: Record<string, unknown>) {
  return stringValue(record.type) === "NOTE";
}

function conversationMessages(payload: ConversationPayload) {
  const contact = asRecord(payload.contact);
  const includeNotes = includeInternalNotes();
  let omittedInternalNoteCount = 0;

  const messages = arrayValue(payload.messages).map((message, index): TaskSourceThreadMessage | null => {
    const record = asRecord(message);
    const note = isInternalNote(record);

    if (note && !includeNotes) {
      omittedInternalNoteCount += 1;
      return null;
    }

    const text = messageText(record);
    const html = messageHtml(record);

    const attachments = messageAttachments(record);
    if (!text && !html && !attachments.length) {
      return null;
    }

    const body = text ?? (note && html ? stripHtml(html) : "");

    return {
      id: idString(record._id) ?? idString(record.id) ?? String(index + 1),
      sender: messageSender(record, contact),
      text: note ? `${internalNoteLabel}${body ? " " + body : ""}` : text ?? "",
      attachments,
      html,
      date: stringValue(record.createdAt) ?? stringValue(record.created_at) ?? stringValue(record.date),
      outgoing: Boolean(record.sentByUserId || record.outgoing),
      ...(note ? { internal: true, visibility: "internal" as const, type: "NOTE" } : {}),
      ...(!note && stringValue(record.type) ? { type: stringValue(record.type) } : {})
    };
  }).filter((message): message is TaskSourceThreadMessage => Boolean(message));

  return { messages, includeInternalNotes: includeNotes, omittedInternalNoteCount };
}

function replyHtml(message: string) {
  const escaped = message
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  return `<p>${escaped.replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br />")}</p>`;
}


const maxWriteChars = 20_000;

function writeText(message: string) {
  const text = message.trim();
  if (!text) throw new Error("The Help Desk message text is empty.");
  if (text.length > maxWriteChars) throw new Error(`The Help Desk message text is longer than ${maxWriteChars} characters.`);
  return text;
}

function normalizedText(value: string | undefined) {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function messageIds(payload: ConversationPayload) {
  return new Set(arrayValue(payload.messages).map(asRecord).map(record => idString(record._id) ?? idString(record.id) ?? ""));
}

// Finds a message created by this write: a new id, the expected NOTE/non-NOTE type, and the same text.
function findWrittenMessage(payload: ConversationPayload, before: Set<string>, kind: "reply" | "note", text: string) {
  return arrayValue(payload.messages).map(asRecord).find(record => {
    const id = idString(record._id) ?? idString(record.id) ?? "";
    const isNote = stringValue(record.type) === "NOTE";
    return id && !before.has(id) && (kind === "note") === isNote && normalizedText(messageText(record)) === normalizedText(text);
  });
}

async function writeConversationMessage(input: {
  ref: TaskSourceResolvedRef;
  kind: "reply" | "note";
  message: string;
  recipientEmail?: string;
}): Promise<HelpdeskWriteResult> {
  const text = writeText(input.message);
  const workspaceIdValue = workspaceId({ ref: input.ref });
  const conversationId = input.ref.externalObjectId;
  const payload = await getConversation(conversationId, workspaceIdValue);
  const contact = asRecord(payload.contact);
  const contactId = idString(contact._id) ?? idString(contact.id);
  if (!contactId) throw new Error("No Help Desk contact is available for this conversation.");
  const currentUser = await getCurrentUser();
  if (!currentUser.uid) throw new Error("No LSO helpdesk user UID is available. Set LSO_HD_AGENT_UID.");

  // Same conversations.sendMessage contract as the Help Desk web composer:
  // type EMAIL sends to the contact; type NOTE is an internal note and carries no email.
  const body: Record<string, unknown> = {
    workspaceId: workspaceIdValue,
    conversationId,
    contactId,
    text,
    type: input.kind === "note" ? "NOTE" : "EMAIL",
    sentByUserId: currentUser.uid,
    sentByUserName: currentUser.name
  };
  let recipientEmail: string | undefined;

  if (input.kind === "reply") {
    recipientEmail = env("LSO_HD_REPLY_TO_EMAIL") || contactEmails(contact)[0];
    if (!recipientEmail) throw new Error("No contact email is available for this conversation.");
    const expected = input.recipientEmail?.trim().toLowerCase();
    if (expected && expected !== recipientEmail.toLowerCase()) {
      throw new Error("The requested recipient does not match this ticket's contact email. Nothing was sent.");
    }
    body.email = recipientEmail;
    body.html = replyHtml(text);
  } else if (input.recipientEmail) {
    throw new Error("Internal notes do not take a recipient. Nothing was posted.");
  } else {
    body.html = replyHtml(text);
  }

  const before = messageIds(payload);
  const base = { kind: input.kind, conversationId, ...(recipientEmail ? { recipientEmail } : {}) };

  try {
    await trpcMutate("conversations.sendMessage", body);
  } catch (error) {
    // A definite 4xx rejection means nothing was written; anything else may have been delivered.
    const status = /returned (4\d\d)\b/.exec(error instanceof Error ? error.message : "")?.[1];
    if (status) throw new Error(`LST Help Desk rejected the ${input.kind === "note" ? "internal note" : "reply"} (${status}).`);
    return { ...base, status: "uncertain" };
  }

  try {
    const written = findWrittenMessage(await getConversation(conversationId, workspaceIdValue), before, input.kind, text);
    if (written) return { ...base, status: "verified", messageId: idString(written._id) ?? idString(written.id) };
  } catch {
    // fall through to uncertain
  }
  return { ...base, status: "uncertain" };
}

async function readConversationStatus(conversationId: string, workspaceIdValue: string) {
  return conversationStatus(asRecord((await getConversation(conversationId, workspaceIdValue)).conversation));
}

async function updateTicketStatus(ref: TaskSourceResolvedRef, requested: unknown): Promise<HelpdeskStatusResult> {
  const status = ticketStatus(requested);
  const workspaceIdValue = workspaceId({ ref });
  const conversationId = ref.externalObjectId;
  const previousStatus = await readConversationStatus(conversationId, workspaceIdValue);
  const base = { kind: "status" as const, conversationId, requestedStatus: status, ...(previousStatus ? { previousStatus } : {}) };

  if (previousStatus === status) {
    return { ...base, status: "verified", observedStatus: previousStatus, changed: false };
  }

  try {
    await trpcMutate("conversations.updateConversationStatus", { conversationId, workspaceId: workspaceIdValue, status });
  } catch (error) {
    // A definite 4xx rejection means nothing changed; anything else may have been applied.
    const code = /returned (4\d\d)\b/.exec(error instanceof Error ? error.message : "")?.[1];
    if (code) throw new Error("LST Help Desk rejected the status change (" + code + ").");
  }

  try {
    const observedStatus = await readConversationStatus(conversationId, workspaceIdValue);
    if (observedStatus === status) return { ...base, status: "verified", observedStatus, changed: true };
    return { ...base, status: "uncertain", ...(observedStatus ? { observedStatus } : {}), changed: true };
  } catch {
    return { ...base, status: "uncertain", changed: true };
  }
}

const provider: TaskSourceProvider = {
  id: providerId,
  name: "LSO Helpdesk",
  automation: {
    markCompleteOnTaskComplete: true,
    postCompletionReplyOnTaskComplete: false
  },

  async resolveUrl({ url }) {
    const conversationId = conversationIdFromUrl(url);

    if (!conversationId) {
      return null;
    }

    const workspaceIdValue = workspaceId({ url });
    const payload = await getConversation(conversationId, workspaceIdValue);
    const conversation = asRecord(payload.conversation);
    const contact = asRecord(payload.contact);

    return {
      provider: providerId,
      externalObjectType: "conversation",
      externalObjectId: conversationId,
      externalUrl: url,
      externalTitle: conversationTitle(conversation),
      externalStatus: conversationStatus(conversation),
      metadata: {
        workspaceId: workspaceIdValue,
        resolvedAt: new Date().toISOString(),
        conversation,
        contact
      }
    };
  },

  async fetchThread({ ref }) {
    const workspaceIdValue = workspaceId({ ref });
    const payload = await getConversation(ref.externalObjectId, workspaceIdValue);
    const conversation = asRecord(payload.conversation);

    const thread = conversationMessages(payload);

    return {
      title: conversationTitle(conversation) ?? ref.externalTitle,
      messages: thread.messages,
      includeInternalNotes: thread.includeInternalNotes,
      omittedInternalNoteCount: thread.omittedInternalNoteCount,
      raw: payload
    };
  },

  async fetchAttachment({ ref, messageId, attachmentId }) {
    if (ref.provider !== providerId || ref.externalObjectType !== "conversation") throw new Error("Invalid HelpDesk reference");
    const payload = await getConversation(ref.externalObjectId, workspaceId({ ref }));
    const message = arrayValue(payload.messages).map(asRecord).find(record =>
      (idString(record._id) ?? idString(record.id)) === messageId &&
      (record.type !== "NOTE" || includeInternalNotes()));
    if (!message) throw new Error("Attachment message not found in conversation");
    return retrieveAttachment(message, attachmentId);
  },

  async postCompletionReply({ ref, message }) {
    const workspaceIdValue = workspaceId({ ref });
    const payload = await getConversation(ref.externalObjectId, workspaceIdValue);
    const contact = asRecord(payload.contact);
    const currentUser = await getCurrentUser();
    const email = env("LSO_HD_REPLY_TO_EMAIL") || contactEmails(contact)[0];

    if (!email) {
      throw new Error("No contact email is available for this conversation.");
    }

    if (!currentUser.uid) {
      throw new Error("No LSO helpdesk user UID is available. Set LSO_HD_AGENT_UID.");
    }

    const input: Record<string, unknown> = {
      workspaceId: workspaceIdValue,
      conversationId: ref.externalObjectId,
      contactId: idString(contact._id) ?? idString(contact.id),
      text: message.trim(),
      html: replyHtml(message.trim()),
      type: "EMAIL",
      sentByUserId: currentUser.uid,
      sentByUserName: currentUser.name,
      email
    };
    const postSendStatus = env("LSO_HD_POST_SEND_STATUS");

    if (postSendStatus) {
      input.conversationStatus = postSendStatus;
    }

    return trpcMutate("conversations.sendMessage", input);
  },

  async sendReply({ ref, message, recipientEmail }) {
    return writeConversationMessage({ ref, kind: "reply", message, recipientEmail });
  },

  async addInternalNote({ ref, message }) {
    return writeConversationMessage({ ref, kind: "note", message });
  },

  async setTicketStatus({ ref, status }) {
    return updateTicketStatus(ref, status);
  },

  async markComplete({ ref }) {
    const result = await updateTicketStatus(ref, completeStatus);
    if (result.status !== "verified") {
      throw new Error("LST Help Desk did not confirm the ticket was closed.");
    }
    return result;
  }
};

export default provider;
export { provider };
