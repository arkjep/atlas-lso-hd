// Mocked Help Desk reads of internal notes. Every request is intercepted; nothing reaches a real Help Desk ticket.
import test from "node:test";
import assert from "node:assert/strict";

process.env.LSO_HD_ACCESS_TOKEN = "test-token-value";
process.env.LSO_HD_TRPC_URL = "https://hd-api.invalid/trpc";
delete process.env.LSO_HD_INCLUDE_INTERNAL_NOTES;

const { provider } = await import("../dist/index.js");

const conversationId = "6b12cfa59e0958d58d8abfb4";
const ref = { provider: "lso-helpdesk", externalObjectType: "conversation", externalObjectId: conversationId, metadata: { workspaceId: "LST" } };
const task = { id: "t", title: "", description: "", urls: [], status: "open" };
const user = { id: "u", email: "u@example.invalid", name: "U" };
const png = { name: "note.png", contentType: "image/png", size: 8, url: "private/storage/key" };

function mockConversation() {
  const messages = [
    { _id: "m1", type: "EMAIL", text: "Student question", createdAt: "2026-12-23T21:12:20.799Z" },
    { _id: "n1", type: "NOTE", text: "Staff note: check transfer basis", sentByUserName: "Staff", sentByUserId: "s1", emailAttachments: [png] },
    { _id: "n2", type: "NOTE", html: "<p>Attachment only note</p>", sentByUserName: "Staff", sentByUserId: "s1" },
    { _id: "m2", type: "EMAIL", text: "Public staff reply", sentByUserId: "s1" }
  ];
  globalThis.fetch = async (url) => {
    const proc = new URL(String(url)).pathname.split("/").pop();
    if (proc === "conversations.getConversation") {
      return Response.json({ result: { data: { conversation: { _id: conversationId, title: "Ticket" }, contact: { _id: "c1", name: "Student" }, messages } } });
    }
    throw new Error("unexpected request " + proc);
  };
}

async function withSetting(value, fn) {
  const previous = process.env.LSO_HD_INCLUDE_INTERNAL_NOTES;
  if (value === undefined) delete process.env.LSO_HD_INCLUDE_INTERNAL_NOTES;
  else process.env.LSO_HD_INCLUDE_INTERNAL_NOTES = value;
  try { return await fn(); }
  finally {
    if (previous === undefined) delete process.env.LSO_HD_INCLUDE_INTERNAL_NOTES;
    else process.env.LSO_HD_INCLUDE_INTERNAL_NOTES = previous;
  }
}

test("by default fetchThread includes internal notes, tagged and labeled as internal", async () => {
  mockConversation();
  await withSetting(undefined, async () => {
    const thread = await provider.fetchThread({ ref, task, user });
    assert.equal(thread.includeInternalNotes, true);
    assert.equal(thread.omittedInternalNoteCount, 0);
    assert.deepEqual(thread.messages.map(m => m.id), ["m1", "n1", "n2", "m2"]);
    const note = thread.messages[1];
    assert.equal(note.internal, true);
    assert.equal(note.visibility, "internal");
    assert.equal(note.type, "NOTE");
    assert.match(note.text, /^\[INTERNAL STAFF NOTE/);
    assert.match(note.text, /Staff note: check transfer basis$/);
    assert.deepEqual(note.attachments.map(a => a.id), ["attachment-1"]);
    assert.match(thread.messages[2].text, /Attachment only note/);
    assert.equal(thread.messages[2].internal, true);
    for (const m of [thread.messages[0], thread.messages[3]]) {
      assert.equal(m.internal, undefined);
      assert.doesNotMatch(m.text, /INTERNAL STAFF NOTE/);
    }
  });
});

test("LSO_HD_INCLUDE_INTERNAL_NOTES=false excludes internal notes and reports the omitted count", async () => {
  mockConversation();
  await withSetting("false", async () => {
    const thread = await provider.fetchThread({ ref, task, user });
    assert.equal(thread.includeInternalNotes, false);
    assert.equal(thread.omittedInternalNoteCount, 2);
    assert.deepEqual(thread.messages.map(m => m.id), ["m1", "m2"]);
  });
});

test("internal note attachments are readable by default and refused when notes are excluded", async () => {
  mockConversation();
  await withSetting("false", async () => {
    await assert.rejects(provider.fetchAttachment({ ref, task, user, messageId: "n1", attachmentId: "attachment-1" }), /Attachment message not found/);
  });
  mockConversation();
  await withSetting(undefined, async () => {
    // The note is found; the download itself then fails on the mocked (non-storage) response.
    await assert.rejects(provider.fetchAttachment({ ref, task, user, messageId: "n1", attachmentId: "attachment-1" }), error => !/Attachment message not found/.test(error.message));
  });
});
